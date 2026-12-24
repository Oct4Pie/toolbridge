import { configService } from "../../services/configService.js";

import { addPath, addQuery, splitUrl } from "./addPath.js";

const normalizePath = (path?: string): string => {
  if (!path) {
    return "";
  }
  return path.startsWith("/") ? path : `/${path}`;
};

export const getProxyBaseUrl = (): string => {
  const host = configService.getProxyHost();
  const port = configService.getProxyPort();
  return `http://${host}:${port}`;
};

export const buildProxyUrl = (path?: string): string => {
  return addPath(getProxyBaseUrl(), normalizePath(path));
};

export const getBackendBaseUrl = (): string => {
  return configService.getBackendUrl();
};

export const buildBackendUrl = (path?: string): string => {
  return addPath(getBackendBaseUrl(), normalizePath(path));
};

export const getOpenAIBackendBaseUrl = (): string => {
  return configService.getOpenAIBackendUrl();
};

export const buildOpenAIBackendUrl = (path?: string): string => {
  return addPath(getOpenAIBackendBaseUrl(), normalizePath(path));
};

export const getOllamaBackendBaseUrl = (): string => {
  return configService.getOllamaBackendUrl();
};

export const buildOllamaBackendUrl = (path?: string): string => {
  return addPath(getOllamaBackendBaseUrl(), normalizePath(path));
};

export const joinOpenAIApiPath = (base: string, path?: string): string => {
  const { address, query } = splitUrl(base);
  const root = address.replace(/\/chat\/completions$/, "").replace(/\/v1$/, "");
  return addQuery(`${root}/v1${normalizePath(path)}`, query);
};

/**
 * The URL the model list is fetched from on an OpenAI-compatible backend.
 *
 * Without `backends.modelsPath` it is `<base>/v1/models`, as before. A path is
 * appended to the base URL, and an absolute `http(s)://` URL is used verbatim,
 * for gateways that serve the list somewhere else.
 */
export const resolveOpenAIModelsUrl = (
  base: string,
  modelsPath?: string,
): string => {
  const path = modelsPath?.trim() ?? "";
  if (path === "") {
    return joinOpenAIApiPath(base, "/models");
  }
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  return addPath(base, normalizePath(path));
};
export { addPath, addQuery, splitUrl } from "./addPath.js";
export { resolveOpenAIChatUrl } from "./chatUrl.js";
