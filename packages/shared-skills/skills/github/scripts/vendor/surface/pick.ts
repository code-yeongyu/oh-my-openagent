// `--pick a,b.c` on the command line: keep only those dotted paths of a printed result, the way `gh --jq` is used
// to cut a large answer down. A list is picked item by item, and so is an `items` list inside a wrapper object.
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const get = (value: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>(
    (at, key) => (isObject(at) ? at[key] : undefined),
    value,
  );

const projectOne = (value: unknown, paths: readonly string[]): unknown => {
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const path of paths) out[path] = get(value, path.split("."));
  return out;
};

export const pick = (result: unknown, paths: readonly string[]): unknown => {
  if (paths.length === 0) return result;
  if (Array.isArray(result))
    return result.map((each) => projectOne(each, paths));
  const items = isObject(result) ? result["items"] : undefined;
  const namesWrapperKey = (path: string) =>
    isObject(result) && Object.hasOwn(result, path.split(".")[0] ?? "");
  if (isObject(result) && Array.isArray(items) && !paths.some(namesWrapperKey))
    return { ...result, items: items.map((each) => projectOne(each, paths)) };
  return projectOne(result, paths);
};
