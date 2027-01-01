// The remote browser workspace panel: the viewer HTML comes from the plugin helper over
// loopback, while the panel frame itself shows the connection status line. The tour only
// captures the empty/disconnected shell: it never asks the helper to launch Chrome.

export default {
  id: "paseo-remote-browser",
  kind: "panel",
  workspace: "demo-shop",
  fixtures: ["demo-shop"],
  ready: /显示这台电脑的 Chrome/.source,
  views: [{ name: "panel", title: "远程浏览器", run: "" }],
};
