import { localImage } from "../../images/prepare.ts";
import { docker, platform } from "../../images/registry.ts";

export async function exportImage(reference: string, preparedId?: string | null, command = docker) {
  if (preparedId === null) throw new Error("Missing prepared image ID for " + reference);

  const info = await command("image", "inspect", "--format", "{{.Id}} {{.Size}}", reference);
  const [id, bytes] = info.split(" ");
  const size = Number(bytes);

  if (!id || !Number.isSafeInteger(size) || size <= 0) throw new Error("Invalid Docker image size");

  if (preparedId !== undefined && id !== preparedId) {
    const selected = await localImage(id, command);
    if (selected !== preparedId) {
      throw new Error(`Firecracker image differs from prepared ${platform} image: ${reference}`);
    }
  }

  return { id, size };
}
