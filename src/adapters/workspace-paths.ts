import { realpath } from "node:fs/promises";
import path from "node:path";

/** Whether a path, after resolving links, is one of the review roots or beneath it. */
export async function pathIsInsideReviewWorkspace(
  reviewRoots: readonly string[],
  candidatePath: string,
): Promise<boolean> {
  const candidate = await realpathOrResolve(candidatePath);
  for (const reviewRoot of new Set(reviewRoots.filter(Boolean))) {
    if (isPathInside(await realpathOrResolve(reviewRoot), candidate)) {
      return true;
    }
  }
  return false;
}

/** Resolve links in the part of the path that exists. */
export async function realpathOrResolve(inputPath: string): Promise<string> {
  try {
    return await realpath(inputPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      const resolved = path.resolve(inputPath);
      const parent = path.dirname(resolved);
      if (parent === resolved) {
        return resolved;
      }
      return path.join(await realpathOrResolve(parent), path.basename(resolved));
    }
    throw error;
  }
}

export function isPathInside(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(parentPath, candidatePath);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
