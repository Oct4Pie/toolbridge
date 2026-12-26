import { addPath, splitUrl } from "./addPath.js";

const DEFAULT_CHAT_PATH = "/chat/completions";

/**
 * The URL a chat request is sent to on an OpenAI-compatible backend.
 *
 * With the default `backends.defaultChatPath`, a base URL that already ends in
 * `/chat/completions` is used as is, `/v1` gets `/chat/completions`, and any other
 * base gets `/v1/chat/completions`. A different path is appended to the base URL,
 * and an absolute `http(s)://` URL is used verbatim, for backends whose chat route
 * is not under the base URL. A query in the base URL stays at the end.
 */
export function resolveOpenAIChatUrl(
  baseUrl: string,
  chatPath: string = DEFAULT_CHAT_PATH,
): string {
  const path = chatPath.trim();
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const { address } = splitUrl(baseUrl);
  if (address === "") {
    return "";
  }
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  if (path !== "" && normalizedPath !== DEFAULT_CHAT_PATH) {
    return addPath(baseUrl, normalizedPath);
  }
  if (address.endsWith("/chat/completions")) {
    return addPath(baseUrl, "");
  }
  if (address.endsWith("/v1")) {
    return addPath(baseUrl, DEFAULT_CHAT_PATH);
  }
  return addPath(baseUrl, `/v1${DEFAULT_CHAT_PATH}`);
}
