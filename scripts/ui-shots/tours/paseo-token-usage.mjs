// The one Settings page of the token-usage plugin: a switch for each provider whose sessions get
// token usage rows. The page reads the plugin's own settings file; the plugin ran its start-up
// checks when the daemon started it, and says on the page why nothing can be counted when
// nothing can. The switches save at once, so the steps press nothing.
//
// The row itself is drawn only in a Claude Code or Codex session that has made a model request,
// which takes a running session: there is no still of it here.
//
// It is a Settings page of the host, opened by its address; with a single page the host draws no
// strip of tabs above it (measured on Paseo 0.21.1).

export default {
  id: "paseo-token-usage",
  kind: "settings",
  screen: "token-usage",
  // Drawn once the settings are read: each row says which way its switch is, whether or not rows can be added here.
  ready: /已开启：会话里显示 Token 用量|已关闭：会话里显示 Token 用量/.source,
  views: [{ name: "settings", title: "Token 用量", run: "" }],
};
