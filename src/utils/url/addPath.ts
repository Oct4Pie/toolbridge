/** A URL without trailing slashes and query, and the query without its "?". */
export function splitUrl(url: string): { address: string; query: string } {
  const [address = "", ...query] = url.split("?");
  return { address: address.replace(/\/+$/, ""), query: query.join("?") };
}

export function addQuery(url: string, query: string): string {
  if (query === "") {
    return url;
  }
  return `${url}${url.includes("?") ? "&" : "?"}${query}`;
}

/** Adds a path to a base URL, whose query stays at the end. */
export function addPath(base: string, path: string): string {
  const { address, query } = splitUrl(base);
  return addQuery(`${address}${path}`, query);
}
