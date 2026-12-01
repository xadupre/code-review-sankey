const SECRET_KEY =
  "(?:passw(?:or)?d|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth[_-]?key)[\\w.-]*";

export type SensitivePattern = [kind: string, pattern: RegExp, group?: number];

/**
 * Patterns for secrets and identifiers: [kind, regex, captured group].
 * When a group is given, only that group is highlighted.
 * Every regex must use the global flag.
 */
export const SENSITIVE: SensitivePattern[] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ["JWT", /\beyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]+/g],
  [
    "token",
    /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,}|glpat-[\w-]{20,}|xox[abprs]-[\w-]{10,}|AIza[\w-]{35}|sk-[\w-]{20,}|npm_[A-Za-z0-9]{36})\b/g,
  ],
  [
    "token",
    /\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|SG\.[\w-]{22}\.[\w-]{43}|SK[0-9a-fA-F]{32}|hf_[A-Za-z0-9]{34,}|pypi-AgEIcHlwaS5vcmc[\w-]{50,}|dckr_pat_[\w-]{27,}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32})\b/g,
  ],
  [
    "access key",
    /\b(?:AKIA|ASIA|AIDA|AROA|AGPA|ANPA|ANVA|AIPA|A3T[A-Z0-9])[0-9A-Z]{16}\b/g,
  ],
  [
    "AWS secret key",
    /\baws[\w.-]*["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    1,
  ],
  ["AWS account ID", /\barn:aws[\w-]*:[\w-]+:[\w-]*:(\d{12}):/g, 1],
  ["Twilio account SID", /\bAC[0-9a-f]{32}\b/g],
  [
    "Azure client secret",
    /(?<![\w~.-])[\w~.-]{3}\dQ~[\w~.-]{31,34}(?![\w~.-])/g,
  ],
  ["SAS signature", /[?&;]sig=([A-Za-z0-9%+/=]{20,})/g, 1],
  ["function key", /[?&]code=([\w-]{20,}(?:={1,2}|%3D){0,2})/g, 1],
  [
    "GCP token",
    /\b(?:GOCSPX-[\w-]{28}|ya29\.[\w-]{20,})|(?<![\w/])1\/\/0[\w-]{20,}/g,
  ],
  ["service account", /"type"\s*:\s*"service_account"/g],
  ["authorization", /\b(?:Bearer|Basic)\s+([A-Za-z0-9~+/._-]{16,}=*)/g, 1],
  ["kubeconfig key", /\bclient-key-data\s*:\s*["']?([A-Za-z0-9+/=]{16,})/g, 1],
  [
    "webhook",
    /https:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/-]+|(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+|[\w-]+\.webhook\.office\.com\/[^\s"'<>]+)/g,
  ],
  [
    "password",
    new RegExp(
      `${SECRET_KEY}["']?\\s*[:=]\\s*(["'\`])([^"'\`\\s]{3,})\\1`,
      "gi",
    ),
    2,
  ],
  [
    "password",
    new RegExp(
      `${SECRET_KEY}\\s*[:=]\\s*(?!["'\`$({\\[])([^\\s"'\`,;(){}\\[\\]]{4,})(?![\\w.]*\\()`,
      "gi",
    ),
    1,
  ],
  [
    "password",
    /\b(?:password|pwd|accountkey|sharedaccesskey|sharedaccesssignature)=([^;\s"']+)/gi,
    1,
  ],
  ["credentials", /:\/\/([^\s:/@]+:[^\s/@]+)@/g, 1],
  [
    "email",
    /(?<![\w.+-])[\w.+-]+@[A-Za-z\d-]+(?:\.[A-Za-z\d-]+)*\.[A-Za-z]{2,}\b/g,
  ],
  [
    "GUID",
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  ],
  ["MAC address", /\b(?:[0-9a-f]{2}([:-]))(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}\b/gi],
  [
    "IP address",
    /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\w.])/g,
  ],
  ["IP address", /(?<![\w:.])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:.])/gi],
];
