// The Claude models screen with nothing saved yet: the empty list, and the two steps of adding a
// provider. Nothing is saved and no endpoint is called: the form is only looked at, and the
// isolated instance's home has no key.

const OPEN = "await click(has('添加第一个 Provider') ? '添加第一个 Provider' : '添加 Provider', 1500);";

export default {
  id: "paseo-claude-models",
  kind: "screen",
  entry: "Claude 模型管理",
  // Drawn once the list offers to add a provider, which it does whether or not one is saved.
  ready: /添加第一个 Provider|添加 Provider/.source,
  views: [
    { name: "list", title: "列表（还没有 Provider）", run: "" },
    { name: "add-presets", title: "添加 Provider：选预设", run: `${OPEN} await waitFor(() => boxOf(), 10000);` },
    {
      name: "add-form",
      title: "添加 Provider：表单",
      run: `${OPEN} await waitFor(() => document.querySelector('[aria-label$="预设添加"]'), 8000); document.querySelector('[aria-label$="预设添加"]').click(); await waitFor(() => document.querySelector('input[aria-label="名称"]'), 8000);`,
    },
    {
      name: "add-custom",
      title: "添加 Provider：自定义",
      run: `${OPEN} await waitFor(() => document.querySelector('[aria-label$="预设添加"]'), 8000); [...document.querySelectorAll('[aria-label$="预设添加"]')].at(-1).click(); await waitFor(() => document.querySelector('input[aria-label="名称"]'), 8000);`,
    },
  ],
};
