// eslint-disable-next-line @typescript-eslint/no-require-imports -- The extension loads this test double via CommonJS.
const path = require("node:path");

const state = {
  commands: new Map(),
  panels: [],
  pickers: [],
  opened: [],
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
  },
  authentication: { getSession: async () => undefined },
  env: {
    openExternal: async (uri) => {
      state.opened.push(uri.toString());
      return true;
    },
  },
};
