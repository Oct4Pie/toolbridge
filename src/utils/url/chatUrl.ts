const DEFAULT_CHAT_PATH = "/chat/completions";

/**
 * The URL a chat request is sent to on an OpenAI-compatible backend.
 *
 * With the default `backends.defaultChatPath`, a base URL that already ends in
 * `/chat/completions` is used as is, `/v1` gets `/chat/completions`, and any other
 * base gets `/v1/chat/completions`. A different path is appended to the base URL,
 * and an absolute `http(s)://` URL is used verbatim, for backends whose chat route
 * is not under the base URL.
 */
export function resolveOpenAIChatUrl(
  baseUrl: string,
  chatPath: string = DEFAULT_CHAT_PATH,
): string {
  const path = chatPath.trim();
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const base = baseUrl.replace(/\/+$/, "");
  if (base === "") {
    return "";
  }
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  if (path !== "" && normalizedPath !== DEFAULT_CHAT_PATH) {
    return `${base}${normalizedPath}`;
  }
  if (base.endsWith("/chat/completions")) {
    return base;
  }
  if (base.endsWith("/v1")) {
    return `${base}/chat/completions`;
  }
  return `${base}/v1/chat/completions`;
}
