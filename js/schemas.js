export const WELCOME_SETTINGS_SCHEMA = {
  uid: 1,
  refs: {
    0: {
      type: "string",
      meta: {},
    },
    1: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        welcomeNoticeVersion: 0,
      },
    },
  },
};

export const THEME_SETTINGS_SCHEMA = {
  uid: 8,
  refs: {
    2: {
      type: "const",
      meta: {
        required: true,
      },
      value: "light",
    },
    4: {
      type: "const",
      meta: {
        required: true,
      },
      value: "dark",
    },
    6: {
      type: "const",
      meta: {
        required: true,
      },
      value: "system",
    },
    7: {
      type: "union",
      meta: {
        default: "system",
      },
      list: [2, 4, 6],
    },
    8: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        preference: 7,
      },
    },
  },
};

export const LOCALE_SETTINGS_SCHEMA = {
  uid: 6,
  refs: {
    2: {
      type: "const",
      meta: {
        required: true,
      },
      value: "zh",
    },
    4: {
      type: "const",
      meta: {
        required: true,
      },
      value: "en",
    },
    5: {
      type: "union",
      meta: {
        required: false,
      },
      list: [2, 4],
    },
    6: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        preference: 5,
      },
    },
  },
};

export const DEEPSEEK_SETTINGS_SCHEMA = {
  uid: 68,
  refs: {
    2: {
      type: "number",
      meta: {
        max: 2147483647,
        default: 500,
      },
    },
    5: {
      type: "number",
      meta: {
        max: 2147483647,
        default: 10000,
      },
    },
    9: {
      type: "number",
      meta: {
        min: 0,
        max: 1,
        default: 0.1,
      },
    },
    10: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        initialDelayMs: 2,
        maxDelayMs: 5,
        jitterRatio: 9,
      },
    },
    12: {
      type: "const",
      meta: {
        required: true,
      },
      value: "normal",
    },
    17: {
      type: "number",
      meta: {
        step: 1,
        min: 0,
        max: 9007199254740991,
        default: 2,
      },
    },
    18: {
      type: "string",
      meta: {},
    },
    20: {
      type: "array",
      meta: {
        default: [
          "EMPTY_RESPONSE",
          "RATE_LIMIT",
          "SERVER",
          "TIMEOUT",
          "TRANSPORT",
        ],
      },
      inner: 18,
    },
    21: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        mode: 12,
        maxRetries: 17,
        retryableCodes: 20,
        backoff: 10,
      },
    },
    23: {
      type: "const",
      meta: {
        required: true,
      },
      value: "always",
    },
    24: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        mode: 23,
        backoff: 10,
      },
    },
    25: {
      type: "union",
      meta: {},
      list: [21, 24],
    },
    27: {
      type: "string",
      meta: {
        required: true,
      },
    },
    28: {
      type: "string",
      meta: {},
    },
    29: {
      type: "string",
      meta: {},
    },
    32: {
      type: "number",
      meta: {
        step: 1,
        min: 1,
      },
    },
    35: {
      type: "number",
      meta: {
        step: 1,
        min: 1,
      },
    },
    36: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        id: 27,
        name: 28,
        description: 29,
        contextWindow: 32,
        maxTokens: 35,
      },
    },
    39: {
      type: "string",
      meta: {
        role: "credential-ref",
        default: "DS_BROWSER_HARNESS_API_KEY",
      },
    },
    40: {
      type: "string",
      meta: {},
    },
    41: {
      type: "union",
      meta: {},
      list: [43, 45],
    },
    43: {
      type: "const",
      meta: {
        required: true,
      },
      value: "enabled",
    },
    45: {
      type: "const",
      meta: {
        required: true,
      },
      value: "disabled",
    },
    46: {
      type: "union",
      meta: {},
      list: [48, 50, 52],
    },
    48: {
      type: "const",
      meta: {
        required: true,
      },
      value: "off",
    },
    50: {
      type: "const",
      meta: {
        required: true,
      },
      value: "high",
    },
    52: {
      type: "const",
      meta: {
        required: true,
      },
      value: "max",
    },
    57: {
      type: "number",
      meta: {
        step: 1,
        min: 1,
        max: 9007199254740991,
        default: 256000,
      },
    },
    61: {
      type: "number",
      meta: {
        step: 1,
        min: 1,
        default: 1000000,
      },
    },
    63: {
      type: "array",
      meta: {
        default: [
          {
            id: "deepseek-flash",
            name: "DS Browser Harness Flash",
            contextWindow: 128000,
          },
          {
            id: "deepseek-v4-pro",
            name: "DS Browser Harness-V4-Pro",
            contextWindow: 128000,
          },
        ],
      },
      inner: 36,
    },
    67: {
      type: "number",
      meta: {
        min: 5e-324,
        max: 2147483647,
        default: 300000,
      },
    },
    68: {
      type: "object",
      meta: {
        default: {},
      },
      dict: {
        apiKeyEnv: 39,
        baseURL: 40,
        thinking: 41,
        reasoningEffort: 46,
        maxTokens: 57,
        defaultContextWindow: 61,
        models: 63,
        streamIdleTimeoutMs: 67,
        retryPolicy: 25,
      },
    },
  },
};
