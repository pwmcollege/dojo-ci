from collections import defaultdict
from functools import cached_property
from math import hypot, isfinite, sqrt
from statistics import median

DEFAULT_SECONDS = 12
MIN_SAMPLES = 3


def measured(value, fallback):
    if type(value) in (int, float) and isfinite(value) and value >= 0:
        return value

    return fallback


def category(scope, name):
    if scope == "private" and (name == "solve" or name.startswith("solve_")):
        return "solve"

    return scope


class Estimates:
    """Use the same duration model for matrix planning and local dispatch."""

    def __init__(self, history):
        self.scripts = history.get("scripts", {})
        self.profiles = history.get("profiles", {})
        self.empty = not self.scripts and not self.profiles

    @cached_property
    def baselines(self):
        # Build medians only when a script has no timing of its own.
        samples = defaultdict(list)

        for key, seconds in self.scripts.items():
            if not measured(seconds, None):
                continue

            samples[None].append(seconds)
            parts = key.split("/", 3)
            if len(parts) == 4:
                module, _, scope, name = parts
                kind = category(scope, name)
                samples[kind].append(seconds)
                samples[kind, module].append(seconds)

        return {
            group: median(values)
            for group, values in samples.items()
            if len(values) >= MIN_SAMPLES
        }

    def baseline(self, task, test):
        module = task.key.partition("/")[0]
        kind = category(test.scope, test.path.name)

        for group in ((kind, module), kind, None):
            if group in self.baselines:
                return self.baselines[group]

        return DEFAULT_SECONDS

    def previous(self, task, test, key):
        seconds = measured(self.scripts.get(key), None)
        return max(0.001, seconds or self.baseline(task, test))

    def predict(self, task, test):
        key = f"{task.key}/{test.identifier}"
        profile = self.profiles.get(key)
        mean = measured(profile.get("mean_seconds"), None) if profile else None

        if mean is None:
            return self.previous(task, test, key), 0

        deviation = measured(profile.get("deviation_seconds"), 0)
        if test.attempts == 1:
            return mean, deviation

        probability = min(1, measured(profile.get("retry_rate"), 0))
        extra = measured(profile.get("retry_seconds"), 0)
        risk = extra * sqrt(probability * (1 - probability))
        return mean + probability * extra, hypot(deviation, risk)

    def script_seconds(self, task, test):
        if self.empty:
            return DEFAULT_SECONDS

        mean, deviation = self.predict(task, test)
        return max(0.001, mean + deviation)

    def durations(self, task):
        """Return the whole task forecast and individual dispatch estimates."""
        if self.empty:
            size = len(task.tests)
            return DEFAULT_SECONDS * size, (DEFAULT_SECONDS,) * size

        if not self.profiles:
            times = [
                self.previous(task, test, f"{task.key}/{test.identifier}")
                for test in task.tests
            ]
            return sum(times), tuple(times)

        expected = 0
        durations = []
        deviations = []

        for test in task.tests:
            mean, deviation = self.predict(task, test)
            expected += mean
            durations.append(max(0.001, mean + deviation))
            deviations.append(deviation)

        # Independent variances add. Allow one standard deviation per task.
        return max(0.001, expected + hypot(*deviations)), tuple(durations)
