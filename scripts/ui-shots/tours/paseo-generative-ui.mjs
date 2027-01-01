// The one Settings page of the generative-ui plugin: whether sessions are told about the
// `paseo-ui` fence, whether widgets may load libraries from the CDN list, and whether a widget's
// follow-up is confirmed before it is sent. The page reads the plugin's own settings file, which
// holds the defaults until a switch moves. The switches save at once, so the steps press nothing.
//
// The widget itself is drawn only inside an agent's reply, in place of a code block the model
// wrote: there is no still of it here.
//
// It is a Settings page of the host, opened by its address; with a single page the host draws no
// strip of tabs above it.

export default {
  id: "paseo-generative-ui",
  kind: "settings",
  screen: "generative-ui",
  // Drawn once the settings are read: the first row says which way its switch is.
  ready: /已开启：之后打开的会话知道|已关闭：会话不知道/.source,
  views: [{ name: "settings", title: "生成式 UI", run: "" }],
};
