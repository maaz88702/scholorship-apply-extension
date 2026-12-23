(() => {
  if (globalThis.__nwpuApplicationAgentLoaded) {
    return;
  }
  globalThis.__nwpuApplicationAgentLoaded = true;

  const MESSAGE_TYPE = "nwpu-agent-action";

  function cssEscape(value) {
    return globalThis.CSS?.escape ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
  }

  function selectorFor(element) {
    if (element.id) {
      return `#${cssEscape(element.id)}`;
    }
    if (element.name) {
      return `[name=${JSON.stringify(element.name)}]`;
    }

    const parts = [];
    let current = element;
    while (current && current !== document.body && parts.length < 6) {
      let part = current.tagName.toLowerCase();
      if (current.id) {
        part += `#${cssEscape(current.id)}`;
        parts.unshift(part);
        break;
      }
      const siblings = current.parentElement
        ? [...current.parentElement.children].filter((sibling) => sibling.tagName === current.tagName)
        : [];
      if (siblings.length > 1) {
        part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      }
      parts.unshift(part);
      current = current.parentElement;
    }
    return parts.join(" > ");
  }

  function labelFor(element) {
    if (element.id) {
      const label = document.querySelector(`label[for="${cssEscape(element.id)}"]`);
      if (label) {
        return label.innerText.trim();
      }
    }
    const parentLabel = element.closest("label");
    if (parentLabel) {
      return parentLabel.innerText.trim();
    }
    return (
      element.getAttribute("aria-label") ||
      element.placeholder ||
      element.name ||
      element.id ||
      element.innerText ||
      ""
    ).trim();
  }

  function collectState() {
    const controls = [...document.querySelectorAll("input, textarea, select, button, a")]
      .filter((element) => {
        const style = getComputedStyle(element);
        return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
      })
      .slice(0, 160)
      .map((element) => {
        const control = {
          selector: selectorFor(element),
          tag: element.tagName.toLowerCase(),
          type: element.type || "",
          label: labelFor(element),
          value: element.value || "",
          disabled: element.disabled || false,
          required: element.required || false
        };
        if (element instanceof HTMLSelectElement) {
          control.options = [...element.options].map((option) => ({
            value: option.value,
            text: option.text
          }));
        }
        return control;
      });

    return {
      url: location.href,
      title: document.title,
      text: document.body.innerText.slice(0, 12000),
      controls
    };
  }

  function setNativeValue(element, value) {
    let prototype = HTMLInputElement.prototype;
    if (element instanceof HTMLTextAreaElement) {
      prototype = HTMLTextAreaElement.prototype;
    } else if (element instanceof HTMLSelectElement) {
      prototype = HTMLSelectElement.prototype;
    }
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    descriptor?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function executeAction(action) {
    if (action.action === "wait") {
      return new Promise((resolve) => setTimeout(resolve, action.milliseconds || 500));
    }

    const element = document.querySelector(action.selector);
    if (!element) {
      throw new Error(`Element not found: ${action.selector}`);
    }

    if (action.action === "fill") {
      setNativeValue(element, String(action.value || ""));
      return { ok: true };
    }

    if (action.action === "upload") {
      if (!(element instanceof HTMLInputElement) || element.type !== "file") {
        throw new Error("The target is not a file input.");
      }
      if (!action.fileData) {
        throw new Error("No file data was supplied.");
      }
      const bytes = new Uint8Array(action.fileData);
      const file = new File([bytes], action.fileName, { type: action.fileType });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      element.files = transfer.files;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }

    if (action.action === "select") {
      if (!(element instanceof HTMLSelectElement)) {
        throw new Error("The target is not a select element.");
      }
      const requested = String(action.value || "").toLowerCase();
      const option = [...element.options].find(
        (candidate) =>
          candidate.value.toLowerCase() === requested ||
          candidate.text.toLowerCase() === requested ||
          candidate.text.toLowerCase().includes(requested)
      );
      if (!option) {
        throw new Error(`Option not found: ${action.value}`);
      }
      setNativeValue(element, option.value);
      return { ok: true };
    }

    if (action.action === "click") {
      element.scrollIntoView({ block: "center" });
      element.click();
      return { ok: true };
    }

    throw new Error(`Unsupported action: ${action.action}`);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== MESSAGE_TYPE) {
      return false;
    }

    (async () => {
      try {
        if (message.action === "collect") {
          sendResponse({ ok: true, state: collectState() });
          return;
        }
        const result = await executeAction(message);
        sendResponse(result);
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
    })();
    return true;
  });
})();
