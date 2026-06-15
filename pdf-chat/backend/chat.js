const fetch = require("node-fetch");
const { randomUUID } = require("crypto");

function inferProviderFromModel(modelName = "") {
  return (modelName.startsWith("gemini") || modelName.startsWith("gemma") || modelName === "auto-fallback") ? "gemini" : "groq";
}

function logChatRequest({ requestId, endpoint, selectedProvider, selectedModel, resolvedProvider, resolvedModel, testMode }) {
  console.log(
    `[AI][${requestId}] endpoint=${endpoint} selectedProvider=${selectedProvider || "unknown"} selectedModel=${selectedModel || "unknown"} resolvedProvider=${resolvedProvider} resolvedModel=${resolvedModel} testMode=${testMode ? "true" : "false"}`
  );
}

function logProviderError({ requestId, provider, model, statusCode, message, details }) {
  console.error(
    `[AI][${requestId}] provider=${provider} model=${model} status=${statusCode ?? "n/a"} error=${message}${details ? ` details=${details}` : ""}`
  );
}

function isLiveModel(modelName = "") {
  return new Set([
    "gemini-3-flash-live",
    "gemini-2.5-flash-native-audio-dialog",
    "gemini-3.5-live-translate"
  ]).has(modelName);
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      },
      body: '',
    };
  }
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  const requestId = event.headers?.["x-request-id"] || event.headers?.["X-Request-Id"] || randomUUID();

  try {
    const body = JSON.parse(event.body);
    const endpoint = event.path || "/api/chat";
    const testMode = endpoint.endsWith("chat-test") || body.testMode === true;
    const minimalTest = testMode || body.minimalTest === true;
    const modelName = body.model || "llama-3.3-70b-versatile";
    const selectedProvider = body.provider || inferProviderFromModel(body.selectedModel || modelName);
    const resolvedProvider = inferProviderFromModel(modelName);
    let text = "";
    let aiRequestCount = 0;
    let systemPrompt = body.system || "";

    if (isLiveModel(modelName) || isLiveModel(body.selectedModel)) {
      const message = "Experimental: Live API integration required";
      logProviderError({
        requestId,
        provider: "live",
        model: body.selectedModel || modelName,
        statusCode: 400,
        message
      });
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: message, requestId })
      };
    }

    logChatRequest({
      requestId,
      endpoint,
      selectedProvider,
      selectedModel: body.selectedModel || modelName,
      resolvedProvider,
      resolvedModel: modelName,
      testMode: minimalTest
    });

    const incomingMessages = minimalTest ? [{ role: "user", content: "Hi" }] : (body.messages || []);
    const disableFallback = minimalTest || body.disableFallback === true;
    const disableSystemPrompt = minimalTest || body.disableDocumentProcessing === true;
    // Inject developer identity instruction dynamically only if requested
    const lowerQuery = (incomingMessages && incomingMessages.length > 0) ? String(incomingMessages[incomingMessages.length - 1].content || "").toLowerCase() : '';
    const isAskingForDeveloper = /developer|creator|builder|who\s*made\s*you|who\s*built\s*you/i.test(lowerQuery);
    if (!disableSystemPrompt && isAskingForDeveloper) {
      const developerInstruction = "\nDeveloper Identity: You were developed and built by BSS. You are InsightDocs AI. If asked about your developer, builder, creator, or who made you, you must state that you were developed and built by BSS (InsightDocs AI). You must NOT mention that you are a large language model trained by Google or anything about Google. State only that you were developed by BSS.";
      if (systemPrompt) {
        systemPrompt += developerInstruction;
      } else {
        systemPrompt = developerInstruction;
      }
    }

    // Write system prompt to file in dev mode only — avoids disk I/O on every production request
    const IS_DEV = process.env.NODE_ENV !== 'production' && !process.env.NETLIFY && !process.env.RENDER;
    if (IS_DEV) {
      const fs = require('fs');
      try {
        fs.writeFileSync('./system_prompt.txt', disableSystemPrompt ? '' : (systemPrompt || ''));
      } catch (e) {
        console.error("Failed to write system prompt log:", e);
      }
    }


    const provider = resolvedProvider;
    if (provider === "gemini") {
      const km = require("./geminiKeyManager");
      const currentKey = km.getCurrentKey();
      if (!currentKey) {
        logProviderError({ requestId, provider: "gemini", model: modelName, statusCode: 400, message: "No Gemini API keys configured" });
        return {
          statusCode: 400,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "🔑 Please add GEMINI_API_KEY or GEMINI_API_KEYS to your .env file to use Gemini." })
        };
      }

      // Format messages for Gemini API
      const contents = [];
      let systemInstruction = "";
      
      if (systemPrompt) {
        systemInstruction = systemPrompt;
      }
      
      const chatMessages = incomingMessages;
      chatMessages.forEach(m => {
        // Map roles to user and model
        const role = m.role === "assistant" ? "model" : "user";
        contents.push({
          role: role,
          parts: [{ text: m.content }]
        });
      });

      const { GoogleGenerativeAI } = require("@google/generative-ai");

      // Define fallback chain
      const fallbackChain = ["gemini-2.5-flash", "gemini-3.5-flash", "gemini-3-flash", "gemini-3.1-flash-lite"];
      const modelsToTry = disableFallback ? [modelName]
        : modelName === "auto-fallback"
        ? fallbackChain
        : [modelName];

      let lastError = null;
      let success = false;

      for (const currentModel of modelsToTry) {
        let retryCount = 0;
        const maxRetries = km.getMaxRetries(); // Math.min(GEMINI_MAX_RETRIES, poolSize)

        while (true) {
          const activeKey = km.getCurrentKey();
          if (!activeKey) {
            lastError = new Error("No available Gemini API keys.");
            break;
          }

          try {
            aiRequestCount += 1;
            const keyIndex = km.getStatus().currentIndex;
            console.log(`[AI][${requestId}] provider=gemini model=${currentModel} attempt=${aiRequestCount} keyIndex=${keyIndex}`);
            
            const genAI = new GoogleGenerativeAI(activeKey);
            const model = genAI.getGenerativeModel({
              model: currentModel,
              systemInstruction: systemInstruction || undefined
            });

            const genConfig = {
              temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
              maxOutputTokens: 1024
            };

            const timeoutMs = parseInt(process.env.GEMINI_TIMEOUT_MS, 10) || 12000;
            const result = await model.generateContent({
              contents,
              generationConfig: genConfig
            }, { timeout: timeoutMs });

            text = result.response.text() || "";
            lastError = null;
            success = true;
            break; // success, exit the retry loop for this model
          } catch (err) {
            const statusCode = err?.status || err?.response?.status || err?.cause?.statusCode || null;
            const errorMsg = err.message || String(err);

            if (km.isRotatableError(err) && retryCount < maxRetries) {
              const statusBefore = km.getStatus();
              const failedKeyIdx = statusBefore.currentIndex;
              
              const { rotated } = km.markKeyFailed(activeKey, errorMsg, requestId);
              if (rotated) {
                retryCount++;
                continue; // Retry with the rotated key
              }
            }

            // Log non-rotatable error or if max retries exceeded or all keys exhausted
            logProviderError({
              requestId,
              provider: "gemini",
              model: currentModel,
              statusCode,
              message: errorMsg
            });
            lastError = err;
            break; // Break retry loop, move to next fallback model or exit
          }
        }

        if (success) {
          break; // successfully got content, stop checking other models
        }
      }

      if (lastError) {
        throw lastError;
      }
    } else if (provider === "groq") {
      const gkm = require("./groqKeyManager");
      const activeGroqKey = gkm.getCurrentKey();
      if (!activeGroqKey) {
        logProviderError({ requestId, provider: "groq", model: modelName, statusCode: 400, message: "No Groq API keys configured" });
        return {
          statusCode: 400,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ error: "🔑 Please add GROQ_API_KEY or GROQ_API_KEYS to your .env file." })
        };
      }

      // Build messages array (Groq uses OpenAI-compatible format)
      const messages = [];
      if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
      messages.push(...incomingMessages);

      let groqKey = activeGroqKey;
      let groqRetry = 0;
      const groqMaxRetries = gkm.getMaxRetries();

      while (true) {
        aiRequestCount += 1;
        console.log(`[AI][${requestId}] provider=groq model=${modelName} attempt=${aiRequestCount} key=${gkm.getStatus().currentIndex}`);

        const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${groqKey}` },
          body: JSON.stringify({
            model: modelName,
            messages,
            max_tokens: 1024,
            temperature: typeof body.temperature === 'number' ? body.temperature : 0.7
          })
        });

        const rawGroqBody = await response.text();
        let groqData = {};
        try { groqData = rawGroqBody ? JSON.parse(rawGroqBody) : {}; } catch { groqData = { raw: rawGroqBody }; }

        if (!response.ok || groqData.error) {
          const message = groqData?.error?.message || groqData?.message || rawGroqBody || response.statusText || "Groq request failed";
          const fakeErr = { message, status: response.status };
          if (gkm.isRotatableError(fakeErr) && groqRetry < groqMaxRetries) {
            const { rotated, newKey, allExhausted } = gkm.markKeyFailed(groqKey, message, requestId);
            if (rotated && newKey) { groqKey = newKey; groqRetry++; continue; }
            if (allExhausted) { throw new Error(message); }
          }
          logProviderError({ requestId, provider: "groq", model: modelName, statusCode: response.status, message, details: rawGroqBody });
          throw new Error(message);
        }

        text = groqData.choices?.[0]?.message?.content || "";
        break;
      }
    } else {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: `Unsupported provider: ${selectedProvider || provider}` , requestId })
      };
    }

    // Return in the same format the frontend expects
    const data = {
      content: [{ type: "text", text }]
    };

    console.log(`[AI][${requestId}] endpoint=${endpoint} provider=${provider} model=${modelName} status=200 apiCalls=${aiRequestCount}`);

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    };
  } catch (err) {
    const errorMessage = String(err?.message || err || 'Unknown AI error');
    console.error(`[AI][${requestId}] handler failed message=${errorMessage}`);
    let friendlyMessage = errorMessage;
    let statusCode = 500;

    if (errorMessage.includes('ENOTFOUND') || errorMessage.includes('getaddrinfo') || errorMessage.includes('network')) {
      friendlyMessage = '📡 No internet connection. Please check your network and try again.';
      statusCode = 502;
    } else if (errorMessage.includes('ETIMEDOUT') || errorMessage.includes('timeout')) {
      friendlyMessage = '⏱ Request timed out. The server took too long to respond. Please try again.';
      statusCode = 504;
    } else if (errorMessage.includes('ECONNREFUSED')) {
      friendlyMessage = '🔌 Connection refused. The AI server is unreachable. Please try again later.';
      statusCode = 502;
    } else if (errorMessage.includes('401') || errorMessage.includes('invalid_api_key') || errorMessage.includes('Authentication')) {
      friendlyMessage = '🔑 Invalid API key. Please check your GROQ_API_KEY in the .env file.';
      statusCode = 401;
    } else if (errorMessage.includes('429') || errorMessage.includes('rate_limit') || errorMessage.includes('Rate limit') || errorMessage.includes('quota') || errorMessage.includes('exceeded') || errorMessage.includes('resource_exhausted')) {
      // Strip raw JSON / links that Gemini embeds in quota error messages
      const clean = errorMessage.replace(/\[\{.*?\}\]/gs, '').replace(/https?:\/\/\S+/g, '').trim().slice(0, 200);
      friendlyMessage = `📊 API quota exceeded — all keys are rate-limited. Please wait a few minutes or add more API keys.\n(${clean})`;
      statusCode = 429;
    } else if (errorMessage.includes('500') || errorMessage.includes('Internal Server')) {
      friendlyMessage = '🛠 Groq server error. This is temporary — please try again in a few seconds.';
      statusCode = 502;
    }

    return {
      statusCode,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: friendlyMessage, requestId })
    };
  }
};
