from math import ceil

OVERHEAD_MINUTES = 10


def minutes(seconds):
    return max(60, ceil(seconds / 60) + OVERHEAD_MINUTES)


def script_limits(task, test, config):
    init = test.init_timeout
    timeout = test.timeout
    attempts = test.attempts

    if None in (init, timeout, attempts):
        policy = config.for_script(task.key, test.path.name)
        init = init if init is not None else policy.init_timeout
        timeout = timeout if timeout is not None else policy.timeout
        attempts = attempts if attempts is not None else policy.attempts

    return attempts, init + timeout if init and timeout else 0


def script_seconds(task, test, config):
    attempts, seconds = script_limits(task, test, config)
    return attempts * seconds


def shared_seconds(limits, workers):
    """Bound the duration of independent scripts with FIFO retries."""
    count = total = longest = 0
    max_attempts = max_time = 0

    for attempts, seconds in limits:
        count += 1
        total += attempts * seconds
        longest = max(longest, attempts * seconds)
        max_attempts = max(max_attempts, attempts)
        max_time = max(max_time, seconds)

    # A script's retries are serial. While it waits, all workers execute
    # other scripts. FIFO puts at most one attempt per other script ahead
    # of any retry, which gives a tighter bound for equal timeouts.
    chain = longest + (total - longest) / workers
    rounds = ceil(count / workers) * max_attempts * max_time
    return min(chain, rounds)


def available_seconds(timeout, elapsed=0):
    return timeout * 60 - max(elapsed, OVERHEAD_MINUTES * 60)
