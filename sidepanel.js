import * as pdfjsLib from "./vendor/pdf.mjs";

const MESSAGE_TYPE = "nwpu-agent-action";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_STEPS = 60;
const MAX_DOCUMENT_TEXT = 2400;

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdf.worker.mjs");

const apiKeyInput = document.querySelector("#api-key");
const modelSelect = document.querySelector("#model");
const visionModelSelect = document.querySelector("#vision-model");
const personalInfoInput = document.querySelector("#personal-info");
const infoFileInput = document.querySelector("#info-file");
const docsFolderInput = document.querySelector("#docs-folder");
const picsFolderInput = document.querySelector("#pics-folder");
const allowSubmitInput = document.querySelector("#allow-submit");
const startButton = document.querySelector("#start");
const stopButton = document.querySelector("#stop");
const userAnswerInput = document.querySelector("#user-answer");
const answerButton = document.querySelector("#answer");
const statusElement = document.querySelector("#status");
const documentStatusElement = document.querySelector("#document-status");

let stopRequested = false;
let activeRun = null;
let pendingQuestion = null;
const documents = new Map();
const folderSources = new Map();

function appendStatus(message) {
  statusElement.textContent += `\n${message}`;
  statusElement.scrollTop = statusElement.scrollHeight;
}

function setStatus(message) {
  statusElement.textContent = message;
}

function setDocumentStatus(message) {
  documentStatusElement.textContent = message;
}

async function saveSettings() {
  await chrome.storage.local.set({
    groqApiKey: apiKeyInput.value,
    model: modelSelect.value,
    visionModel: visionModelSelect.value,
    personalInfo: personalInfoInput.value,
    allowSubmit: allowSubmitInput.checked
  });
}

async function loadSettings() {
  const settings = await chrome.storage.local.get([
    "groqApiKey",
    "model",
    "visionModel",
    "personalInfo",
    "allowSubmit"
  ]);
  apiKeyInput.value = settings.groqApiKey || "";
  modelSelect.value = settings.model || "openai/gpt-oss-20b";
  visionModelSelect.value =
    settings.visionModel || "meta-llama/llama-4-maverick-17b-128e-instruct";
  personalInfoInput.value = settings.personalInfo || "";
  allowSubmitInput.checked = settings.allowSubmit === true;
}

function normalizeName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function classifyDocument(fileName, source) {
  const name = normalizeName(fileName);
  if (name.includes("profile")) return "profile_photo";
  if (name.includes("passport")) return "passport";
  if (name.includes("cnic")) return "cnic";
  if (name.includes("transcript")) return "transcript";
  if (name.includes("matric")) return "matric_certificate";
  if (name.includes("fsc") || name.includes("f sc")) return "fsc_certificate";
  if (name.includes("degree")) return "degree";
  if (name.includes("dit") || name.includes("information technology")) {
    return "information_technology_diploma";
  }
  if (name.includes("recommend")) return "recommendation_letter";
  if (name.includes("eng proficiency") || name.includes("english")) {
    return "english_proficiency";
  }
  return source === "pics" ? "image_document" : "document";
}

function isPdf(file) {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

function isImage(file) {
  return file.type.startsWith("image/");
}

function truncate(text, limit = MAX_DOCUMENT_TEXT) {
  return text.length > limit ? `${text.slice(0, limit)}\n...[truncated]` : text;
}

async function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(reader.error || new Error("Could not read the file."));
    reader.readAsDataURL(blob);
  });
}

async function resizeImage(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("Could not resize the image."))),
      "image/jpeg",
      0.82
    );
  });
}

async function callGroqVision(apiKey, model, blob, prompt) {
  const resized = await resizeImage(blob);
  const base64 = await blobToBase64(resized);
  const response = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 1200,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            {
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${base64}` }
            }
          ]
        }
      ]
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Vision request failed (${response.status}): ${errorText}`);
  }
  const result = await response.json();
  return result?.choices?.[0]?.message?.content || "";
}

async function extractPdfText(file) {
  const data = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const pieces = [];
  for (let pageNumber = 1; pageNumber <= Math.min(pdf.numPages, 8); pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    pieces.push(content.items.map((item) => item.str).join(" "));
  }
  return {
    text: pieces.join("\n").trim(),
    pdf
  };
}

async function renderPdfPage(pdf, pageNumber) {
  const page = await pdf.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1.5 });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const context = canvas.getContext("2d");
  await page.render({ canvasContext: context, viewport }).promise;
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not render PDF page."))),
      "image/jpeg",
      0.82
    );
  });
}

async function analyzeDocument(documentInfo) {
  const { file, category } = documentInfo;
  documentInfo.status = "Analyzing";

  if (isPdf(file)) {
    const { text, pdf } = await extractPdfText(file);
    documentInfo.text = text;
    if (text.length < 80) {
      const ocrPieces = [];
      for (
        let pageNumber = 1;
        pageNumber <= Math.min(pdf.numPages, 3);
        pageNumber += 1
      ) {
        const blob = await renderPdfPage(pdf, pageNumber);
        const ocr = await callGroqVision(
          apiKeyInput.value.trim(),
          visionModelSelect.value,
          blob,
          `Extract all visible text from this ${category} document. Return plain text only.`
        );
        ocrPieces.push(ocr);
      }
      documentInfo.text = ocrPieces.join("\n").trim();
    }
  } else if (isImage(file) && category !== "profile_photo") {
    documentInfo.text = await callGroqVision(
      apiKeyInput.value.trim(),
      visionModelSelect.value,
      file,
      `Identify this document and extract all visible text and key fields. Return plain text only.`
    );
  } else {
    documentInfo.text = "";
  }

  documentInfo.status = "Ready";
  documentInfo.text = truncate(documentInfo.text || "");
}

async function loadFolder(input, source) {
  const files = [...input.files];
  if (!files.length) return;

  folderSources.set(source, files);
  documents.clear();
  for (const [folderSource, folderFiles] of folderSources.entries()) {
    for (const file of folderFiles) {
      const key = file.name.toLowerCase();
      documents.set(key, {
        file,
        fileName: file.name,
        source: folderSource,
        category: classifyDocument(file.name, folderSource),
        status: "Pending",
        text: ""
      });
    }
  }

  setDocumentStatus("Analyzing documents...");
  const items = [...documents.values()];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    setDocumentStatus(`Analyzing ${index + 1}/${items.length}: ${item.fileName}`);
    try {
      await analyzeDocument(item);
    } catch (error) {
      item.status = `Error: ${error.message}`;
      item.text = "";
    }
  }

  setDocumentStatus(
    [...documents.values()]
      .map(
        (item) =>
          `${item.fileName} — ${item.category} — ${item.status}${item.text ? `\n${item.text.slice(0, 180)}` : ""}`
      )
      .join("\n\n")
  );
  appendStatus(`Loaded ${documents.size} document(s).`);
}

function documentContext() {
  return [...documents.values()].map((item) => ({
    fileName: item.fileName,
    category: item.category,
    source: item.source,
    status: item.status,
    textPreview: item.text.slice(0, 240)
  }));
}

function compactState(state) {
  return {
    url: state.url,
    title: state.title,
    text: state.text.slice(0, 5000),
    controls: state.controls.slice(0, 80)
  };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) {
    throw new Error("No active tab is available.");
  }
  const url = new URL(tab.url);
  if (url.hostname !== "admission.nwpu.edu.cn") {
    throw new Error("Open https://admission.nwpu.edu.cn/ in the active tab.");
  }
  return tab;
}

async function injectAgent(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"]
  });
}

async function sendToContent(tabId, message) {
  let action = { ...message };
  if (action.action === "upload") {
    const documentInfo = documents.get(String(action.fileName || "").toLowerCase());
    if (!documentInfo) {
      throw new Error(`Document not found: ${action.fileName}`);
    }
    action.fileData = await documentInfo.file.arrayBuffer();
    action.fileType = documentInfo.file.type;
    action.fileName = documentInfo.file.name;
  }
  return chrome.tabs.sendMessage(tabId, {
    type: MESSAGE_TYPE,
    ...action
  });
}

async function collectState(tabId) {
  const response = await sendToContent(tabId, { action: "collect" });
  if (!response?.ok) {
    throw new Error(response?.error || "Failed to collect page state.");
  }
  return response.state;
}

function systemPrompt(allowSubmit) {
  return `You are a decisive browser agent for a university scholarship/application form.

Use only the personal data and document text supplied by the user. Never invent or guess.
Use document file names and categories to choose uploads. If required information is unavailable, ask.
Return exactly one JSON object with one action.

Allowed actions:
{"action":"fill","selector":"CSS selector","value":"value","reason":"why"}
{"action":"select","selector":"CSS selector","value":"option text or value","reason":"why"}
{"action":"click","selector":"CSS selector","reason":"why"}
{"action":"upload","selector":"CSS selector","fileName":"exact file name","reason":"why"}
{"action":"inspect_document","fileName":"exact file name","question":"what information to extract","reason":"why"}
{"action":"wait","milliseconds":500,"reason":"why"}
{"action":"ask","question":"specific question","reason":"why"}
{"action":"done","summary":"what was completed","reason":"why"}

Decision rules:
- Inspect labels, required markers, option lists, page text, history and memory.
- Fill fields only when there is a clear, exact match.
- Use the closest valid dropdown option; do not fabricate.
- For upload fields, select the exact document whose name/category matches the requested document.
- Use inspect_document when a document's text preview is not enough.
- Never enter passwords, OTPs, bank details, or payment data.
- Never submit final application unless allowSubmit is true.
- ${allowSubmit ? "Final submission is explicitly enabled." : "Final submission is disabled. Stop before final submission."}
- If a required field is missing, ask one specific question rather than guessing.
- If a field is already filled correctly, move to the next field.
- Do not repeat successful actions.
- Keep the user informed through the reason field.
- Return JSON only.`;
}

function parseModelResponse(response) {
  const content = response?.choices?.[0]?.message?.content;
  if (!content) throw new Error("The model returned no content.");
  const parsed = JSON.parse(content);
  if (!parsed.action) throw new Error("The model response has no action.");
  return parsed;
}

async function callGroq(apiKey, model, personalInfo, state, allowSubmit, history, memory) {
  const response = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt(allowSubmit) },
        {
          role: "user",
          content: `PERSONAL DATA:\n${personalInfo || "(none provided)"}\n\nAVAILABLE DOCUMENTS:\n${JSON.stringify(documentContext())}\n\nPAGE STATE:\n${JSON.stringify(compactState(state))}\n\nACTION HISTORY:\n${JSON.stringify(history.slice(-12))}\n\nMEMORY:\n${JSON.stringify(memory)}`
        }
      ]
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Groq request failed (${response.status}): ${errorText}`);
  }
  return parseModelResponse(await response.json());
}

async function runLoop(run) {
  try {
    while (run.step <= MAX_STEPS) {
      if (stopRequested) {
        appendStatus("Stopped by user.");
        return;
      }
      appendStatus(`Step ${run.step}: deciding the next action...`);
      const action = await callGroq(
        apiKeyInput.value.trim(),
        modelSelect.value,
        personalInfoInput.value,
        run.state,
        allowSubmitInput.checked,
        run.history,
        run.memory
      );
      appendStatus(`Action: ${action.action} — ${action.reason || ""}`);
      run.history.push({
        step: run.step,
        action: action.action,
        selector: action.selector,
        fileName: action.fileName,
        reason: action.reason
      });

      if (action.action === "done") {
        appendStatus(action.summary || "Completed.");
        return;
      }
      if (action.action === "ask") {
        pendingQuestion = action.question;
        appendStatus(`User input needed: ${action.question}`);
        userAnswerInput.disabled = false;
        answerButton.disabled = false;
        return;
      }

      if (action.action === "inspect_document") {
        const documentInfo = documents.get(String(action.fileName || "").toLowerCase());
        if (!documentInfo) {
          throw new Error(`Document not found: ${action.fileName}`);
        }
        run.memory.documentDetails ||= {};
        run.memory.documentDetails[documentInfo.fileName] = {
          question: action.question,
          text: documentInfo.text
        };
        appendStatus(`Inspected ${documentInfo.fileName}: ${action.question}`);
        run.step += 1;
        continue;
      }

      if (action.action === "wait") {
        await new Promise((resolve) => setTimeout(resolve, action.milliseconds || 500));
      } else {
        const result = await sendToContent(run.tab.id, action);
        if (!result?.ok) {
          throw new Error(result?.error || "The page action failed.");
        }
      }

      run.step += 1;
      await new Promise((resolve) => setTimeout(resolve, 700));
      run.state = await collectState(run.tab.id);
    }
    appendStatus(`Stopped after ${MAX_STEPS} steps.`);
  } catch (error) {
    appendStatus(`Error: ${error.message}`);
  } finally {
    if (!pendingQuestion) {
      startButton.disabled = false;
      stopButton.disabled = true;
    }
  }
}

async function runAgent() {
  stopRequested = false;
  pendingQuestion = null;
  startButton.disabled = true;
  stopButton.disabled = false;
  answerButton.disabled = true;
  userAnswerInput.disabled = true;
  setStatus("Starting...");

  try {
    await saveSettings();
    if (!apiKeyInput.value.trim()) throw new Error("Enter a Groq API key.");
    if (!personalInfoInput.value.trim() && !documents.size) {
      throw new Error("Enter personal information or load the docs/pics folders.");
    }

    const tab = await getActiveTab();
    appendStatus(`Active page: ${tab.url}`);
    await injectAgent(tab.id);
    appendStatus("Content agent ready.");

    activeRun = {
      tab,
      state: await collectState(tab.id),
      history: [],
      memory: { documentDetails: {} },
      step: 1
    };
    await runLoop(activeRun);
  } catch (error) {
    appendStatus(`Error: ${error.message}`);
    startButton.disabled = false;
    stopButton.disabled = true;
  }
}

apiKeyInput.addEventListener("change", saveSettings);
modelSelect.addEventListener("change", saveSettings);
visionModelSelect.addEventListener("change", saveSettings);
personalInfoInput.addEventListener("change", saveSettings);
allowSubmitInput.addEventListener("change", saveSettings);

infoFileInput.addEventListener("change", async () => {
  const [file] = infoFileInput.files;
  if (!file) return;
  try {
    personalInfoInput.value = await file.text();
    await saveSettings();
    appendStatus(`Loaded ${file.name}.`);
  } catch (error) {
    appendStatus(`Could not load the file: ${error.message}`);
  }
});

docsFolderInput.addEventListener("change", async () => {
  try {
    await loadFolder(docsFolderInput, "docs");
  } catch (error) {
    setDocumentStatus(`Could not load docs: ${error.message}`);
  }
});

picsFolderInput.addEventListener("change", async () => {
  try {
    await loadFolder(picsFolderInput, "pics");
  } catch (error) {
    setDocumentStatus(`Could not load pics: ${error.message}`);
  }
});

startButton.addEventListener("click", runAgent);
stopButton.addEventListener("click", () => {
  stopRequested = true;
  stopButton.disabled = true;
  appendStatus("Stopping...");
});

answerButton.addEventListener("click", async () => {
  const answer = userAnswerInput.value.trim();
  if (!answer || !pendingQuestion) return;
  personalInfoInput.value += `\n${pendingQuestion}: ${answer}`;
  await saveSettings();
  appendStatus(`User answer: ${answer}`);
  pendingQuestion = null;
  userAnswerInput.value = "";
  userAnswerInput.disabled = true;
  answerButton.disabled = true;
  stopButton.disabled = false;
  await runLoop(activeRun);
});

loadSettings().catch((error) => {
  setStatus(`Could not load settings: ${error.message}`);
});
