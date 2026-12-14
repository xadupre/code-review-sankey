// eslint-disable-next-line @typescript-eslint/no-require-imports -- The extension loads this test double via CommonJS.
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- See above.
const { readFile, writeFile } = require("node:fs/promises");

const state = {
  commands: new Map(),
  panels: [],
  pickers: [],
  opened: [],
  editors: [],
  documents: new Map(),
  errors: [],
};
const disposable = () => ({ dispose() {} });

class Uri {
  constructor(scheme, value) {
    this.scheme = scheme;
    this.fsPath = value;
    this.value = value;
  }
  static file(value) {
    return new Uri("file", value);
  }
  static joinPath(uri, ...parts) {
    return Uri.file(path.join(uri.fsPath, ...parts));
  }
  static parse(value) {
    return new Uri(new URL(value).protocol.slice(0, -1), value);
  }
  toString() {
    return this.scheme === "file" ? `file://${this.value}` : this.value;
  }
}

class Range {
  constructor(start, end, endLine, endCharacter) {
    this.start =
      typeof start === "number" ? { line: start, character: end } : start;
    this.end =
      typeof start === "number"
        ? { line: endLine, character: endCharacter }
        : end;
  }
}

class WorkspaceEdit {
  changes = [];
  replace(uri, range, text) {
    this.changes.push({ uri, range, text });
  }
}

class QuickPick {
  constructor() {
    this.listeners = {};
    this.items = [];
    this.selectedItems = [];
    this.activeItems = [];
    this.value = "";
    this.visible = false;
  }
  onDidChangeValue(callback) {
    this.listeners.change = callback;
    return disposable();
  }
  onDidAccept(callback) {
    this.listeners.accept = callback;
    return disposable();
  }
  onDidHide(callback) {
    this.listeners.hide = callback;
    return disposable();
  }
  show() {
    this.visible = true;
  }
  hide() {
    if (!this.visible) return;
    this.visible = false;
    this.listeners.hide();
  }
  dispose() {
    this.disposed = true;
  }
  setValue(value) {
    this.value = value;
    this.listeners.change(value);
  }
  accept() {
    this.listeners.accept();
  }
}

class Panel {
  constructor(title) {
    this.title = title;
    this.active = true;
    const messages = [];
    this.webview = {
      messages,
      cspSource: "test-resource:",
      asWebviewUri: (uri) => uri,
      onDidReceiveMessage: (callback) => {
        this.receive = callback;
        return disposable();
      },
      postMessage: async (message) => {
        messages.push(message);
        return true;
      },
    };
  }
  onDidDispose(callback) {
    this.didDispose = callback;
  }
  dispose() {
    this.didDispose();
  }
  send(message) {
    return this.receive(message);
  }
}

module.exports = {
  state,
  Uri,
  Range,
  WorkspaceEdit,
  EndOfLine: { LF: 1, CRLF: 2 },
  ViewColumn: { Active: 1, Beside: 2 },
  commands: {
    registerCommand(name, callback) {
      state.commands.set(name, callback);
      return disposable();
    },
  },
  workspace: {
    isTrusted: true,
    workspaceFolders: [],
    getWorkspaceFolder: () => undefined,
    onDidChangeConfiguration: disposable,
    getConfiguration: () => ({
      get: (name, fallback) =>
        name === "allowlistPath" ? process.env.SANKEY_TEST_ALLOWLIST : fallback,
    }),
    async openTextDocument(uri) {
      const current = state.documents.get(uri.fsPath);
      if (current?.isDirty) return current;
      const disk = await readFile(uri.fsPath, "utf8");
      const document = {
        eol: disk.includes("\r\n") ? 2 : 1,
        isDirty: false,
        text: disk.replace(/^\uFEFF/, ""),
        getText() {
          return this.text;
        },
        positionAt: (offset) => ({ offset }),
        async save() {
          await writeFile(
            uri.fsPath,
            (disk.startsWith("\uFEFF") ? "\uFEFF" : "") + this.text,
          );
          this.isDirty = false;
          return true;
        },
      };
      state.documents.set(uri.fsPath, document);
      return document;
    },
    async applyEdit(edit) {
      for (const { uri, range, text } of edit.changes) {
        const document = state.documents.get(uri.fsPath);
        document.text =
          document.text.slice(0, range.start.offset) +
          text +
          document.text.slice(range.end.offset);
        document.isDirty = true;
      }
      return true;
    },
  },
  window: {
    activeTextEditor: undefined,
    createWebviewPanel: (_type, title) => {
      const panel = new Panel(title);
      state.panels.push(panel);
      return panel;
    },
    createQuickPick: () => {
      const picker = new QuickPick();
      state.pickers.push(picker);
      return picker;
    },
    showErrorMessage: async (message) => {
      state.errors.push(message);
    },
    showTextDocument: async (uri, options) => {
      state.editors.push({ uri, options });
    },
  },
  authentication: { getSession: async () => undefined },
  env: {
    openExternal: async (uri) => {
      state.opened.push(uri.toString());
      return true;
    },
  },
};
