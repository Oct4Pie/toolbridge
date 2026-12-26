import axios from "axios";

import { OLLAMA_ENDPOINTS } from "../constants/endpoints.js";
import { logger } from "../logging/index.js";
import { configService } from "../services/configService.js";
import { modelService } from "../services/index.js";
import { modelConverter } from "../translation/converters/modelConverter.js";
import {
  HTTPError,
  sendHTTPError,
  sendValidationError,
} from "../utils/http/errorResponseHandler.js";
import {
  extractAuthHeader,
  sendSuccessJSON,
} from "../utils/http/handlerUtils.js";
import { resolveOllamaAuthHeader } from "../utils/http/index.js";
import { buildOllamaBackendUrl } from "../utils/url/index.js";

import type { OllamaModel } from "../translation/types/models.js";
import type { ShowResponse } from "../types/generated/ollama/show.js";
import type { Request, Response } from "express";

function mergeCapabilities(
  fromBackend: string[] | undefined,
  fromToolBridge: string[],
): string[] {
  return [...new Set([...(fromBackend ?? []), ...fromToolBridge])];
}

/** What clients read here is mostly the context length, which has the family in its name. */
function modelInfo(
  { details: { family } }: OllamaModel,
  contextLength: number | undefined,
): ShowResponse["model_info"] {
  return {
    "general.architecture": family,
    ...(contextLength && { [`${family}.context_length`]: contextLength }),
  } as ShowResponse["model_info"];
}

export default async function ollamaShowHandler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const backendMode = configService.getBackendMode();
    const authHeader = extractAuthHeader(req);

    logger.debug(
      `[OLLAMA SHOW] Request body: ${JSON.stringify(req.body)} (backend mode: ${backendMode})`,
    );

    interface ShowRequest {
      name?: string;
      model?: string;
      [key: string]: unknown;
    }

    const showRequest = req.body as ShowRequest;
    // Some clients send the field they don't use as an empty text.
    const requested = [showRequest.model, showRequest.name].find(Boolean);
    const modelName = requested && configService.getBackendModel(requested);

    if (!modelName) {
      logger.error(
        `[OLLAMA SHOW] Missing model name in request body: ${JSON.stringify(req.body)}`,
      );
      sendValidationError(res, "Model name is required", "OLLAMA SHOW");
      return;
    }

    logger.debug(`[OLLAMA SHOW] Getting model info: model=${modelName}`);

    let response: ShowResponse;

    if (backendMode === "openai") {
      logger.debug(
        `[OLLAMA SHOW] Synthesizing Ollama format response from OpenAI model`,
      );

      const universalModels = await modelService.getUniversalModels(authHeader);
      const targetModel = universalModels.find(
        (m) => m.id === modelName || m.name === modelName,
      );

      if (!targetModel) {
        throw new HTTPError(`Model not found: ${modelName}`, 404);
      }

      const ollamaModel = modelConverter.toOllama(targetModel);

      response = {
        // The backend tells nothing about these.
        license: "",
        parameters: "",
        modelfile: `# Model: ${modelName}\n# ToolBridge: Tool calling enabled via XML translation layer\nFROM ${modelName}`,
        template: `{{- if .Tools }}
<|im_start|>system
You have access to the following tools:
{{- range .Tools }}
- {{ .Function.Name }}: {{ .Function.Description }}
{{- end }}

When calling tools, use this XML format:
<toolbridge_calls>
  <tool_name>
    <param>value</param>
  </tool_name>
</toolbridge_calls>
<|im_end|>
{{- end }}
<|im_start|>user
{{ .Prompt }}<|im_end|>
<|im_start|>assistant
`,
        details: {
          parent_model: ollamaModel.details.parent_model,
          format: ollamaModel.details.format,
          family: ollamaModel.details.family,
          families: ollamaModel.details.families,
          parameter_size: ollamaModel.details.parameter_size,
          quantization_level: ollamaModel.details.quantization_level,
        },
        model_info: modelInfo(ollamaModel, targetModel.contextLength),
        tensors: [],
        capabilities: ollamaModel.capabilities ?? [
          "chat",
          "completion",
          "tools",
          "function_calling",
        ],
        modified_at: ollamaModel.modified_at,
      };

      logger.debug(
        `[OLLAMA SHOW] Synthesized Ollama format response for OpenAI model: ${modelName}`,
      );
    } else {
      const backendAuth = resolveOllamaAuthHeader(authHeader);
      const backendResponse = await axios.post<ShowResponse>(
        buildOllamaBackendUrl(OLLAMA_ENDPOINTS.SHOW),
        { name: modelName },
        {
          headers: backendAuth ? { Authorization: backendAuth } : {},
          timeout: 30000,
        },
      );

      response = backendResponse.data;

      if (response.details) {
        const ollamaModel: OllamaModel = {
          name: modelName,
          model: modelName,
          modified_at: response.modified_at ?? new Date().toISOString(),
          size: 0,
          digest: "",
          details: response.details,
        };

        const universalModel = modelConverter.fromOllama(ollamaModel);
        const withCapabilities = modelConverter.toOllama(universalModel);

        // Keep what the backend reports (it knows which models take images)
        // and add what ToolBridge provides on top, such as tools.
        response.capabilities = mergeCapabilities(
          response.capabilities,
          withCapabilities.capabilities ?? ["completion", "tools"],
        );

        logger.info(
          `[OLLAMA SHOW] Added capabilities for ${modelName}:`,
          response.capabilities,
        );
      } else {
        response.capabilities = mergeCapabilities(response.capabilities, [
          "completion",
          "tools",
        ]);
        logger.warn(
          `[OLLAMA SHOW] No details for ${modelName}, using default capabilities`,
        );
      }

      if (typeof response.template === "string") {
        const hasToolsSupport = response.template.includes("{{- if .Tools }}");

        if (!hasToolsSupport) {
          const toolSection = `{{- if .Tools }}
<|im_start|>system
You have access to the following tools:
{{- range .Tools }}
- {{ .Function.Name }}: {{ .Function.Description }}
{{- end }}

When calling tools, use this XML format:
<toolbridge_calls>
  <tool_name>
    <param>value</param>
  </tool_name>
</toolbridge_calls>
<|im_end|>
{{- end }}
`;
          response.template = toolSection + response.template;
          logger.debug(`[OLLAMA SHOW] Added tool support to template`);
        }
      }

      if (typeof response.modelfile === "string") {
        const toolNote =
          "# ToolBridge: Tool calling enabled via XML translation layer\n";
        if (!response.modelfile.includes("ToolBridge")) {
          response.modelfile = toolNote + response.modelfile;
        }
      }
    }

    logger.debug(
      `[OLLAMA SHOW] Returning detailed model info with capabilities`,
    );

    sendSuccessJSON(res, response, "OLLAMA SHOW");
  } catch (error) {
    sendHTTPError(res, error, "OLLAMA SHOW");
  }
}
