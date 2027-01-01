/**
 * The generative UI protocol, in one place: the fence the model writes, the
 * messages a widget and the host exchange, every limit, and the instructions
 * that teach a model the format. The client and the server both read it, and
 * the tests pin the prompt to the names in here so they cannot drift apart.
 */

/** The id Paseo installs this plugin under. */
export const GENERATIVE_UI_PLUGIN_ID = "generative-ui";

/** The fence language that draws an interactive widget in place of a code block. */
export const FENCE_LANGUAGE = "paseo-ui";

/** The title shown above a widget that declares none. */
export const DEFAULT_TITLE = "交互界面";

/** A fragment past this size stays a code block: too big to be a widget. */
export const MAX_FRAGMENT_BYTES = 256 * 1024;
/** The longest prompt a widget may ask the agent, in characters. */
export const MAX_PROMPT_CHARS = 8000;
/** The longest title a widget may give itself or a follow-up. */
export const MAX_TITLE_CHARS = 120;
/** The most a widget may save of its state, serialized, in bytes. */
export const MAX_STATE_BYTES = 16 * 1024;
/** The longest external link the host will look at. */
export const MAX_URL_CHARS = 2048;

/** The hosts a widget may load script libraries from, when the setting allows. */
export const LIBRARY_HOSTS = ["cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "esm.sh"] as const;
/** The host a widget may load a stylesheet with fonts from; the font files themselves come from its sibling host. */
export const FONT_HOST = "fonts.googleapis.com";

/**
 * The origins a widget may load script libraries and fonts from, when the
 * setting allows. `connect-src` stays closed, so nothing can fetch.
 */
export const CDN_ORIGINS = [
  ...LIBRARY_HOSTS.map((host) => `https://${host}/`),
  `https://${FONT_HOST}/`,
  "https://fonts.gstatic.com/",
] as const;

/** Messages the host sends into a widget. */
export const HOST_MESSAGE = {
  /** Theme, saved state and what the widget may do; sent on load and again on the widget's hello. */
  init: "paseo-ui/init",
  /** A new theme, as the host switches between light and dark. */
  theme: "paseo-ui/theme",
  /** Whether a state write was stored. */
  stateResult: "paseo-ui/state-result",
} as const;

/** Messages a widget sends to the host. Everything here is untrusted. */
export const WIDGET_MESSAGE = {
  /** Sent as soon as the widget's bridge is listening. */
  hello: "paseo-ui/hello",
  /** Asks the agent to continue with a prompt the widget wrote. */
  followUp: "paseo-ui/follow-up",
  /** Asks the host to open a web link. */
  openExternal: "paseo-ui/open-external",
  /** Saves the widget's state; answered with a state result carrying the same id. */
  stateWrite: "paseo-ui/state-write",
} as const;

/** The theme colors a widget reads, as CSS variables set on its root. */
export const THEME_VARIABLES = {
  bg: "--paseo-bg",
  surface: "--paseo-surface",
  raised: "--paseo-raised",
  text: "--paseo-text",
  muted: "--paseo-muted",
  border: "--paseo-border",
  accent: "--paseo-accent",
  accentText: "--paseo-accent-text",
  success: "--paseo-success",
  warning: "--paseo-warning",
  danger: "--paseo-danger",
} as const;

/** Six chart series colors that follow the theme. */
export const SERIES_VARIABLES = [
  "--paseo-series-1",
  "--paseo-series-2",
  "--paseo-series-3",
  "--paseo-series-4",
  "--paseo-series-5",
  "--paseo-series-6",
] as const;

/** The classes the widget shell styles, so plain markup already follows the theme. */
export const BASE_CLASSES = [
  "paseo-card",
  "paseo-btn",
  "paseo-btn-primary",
  "paseo-input",
  "paseo-badge",
  "paseo-row",
  "paseo-grid",
  "paseo-table",
] as const;

/**
 * What a session is told about the format. Appended to the system prompt for
 * each session opened while the setting is on; not saved on the agent.
 */
export const SYSTEM_PROMPT = `You can draw interactive UI inline in this conversation ("generative UI"). When a picture, a small tool or a mockup helps the user see, compare or explore something (a chart, a simulator with sliders, a side-by-side comparison, an interface draft), write ONE fenced code block tagged ${FENCE_LANGUAGE}; the host draws it in place of the block:

\`\`\`${FENCE_LANGUAGE}
<!--${FENCE_LANGUAGE} title="Compound interest"-->
<div id="interest">...</div>
<script>...</script>
\`\`\`

Content:
- An HTML fragment only: no <html>, <head> or <body>. The first line may be <!--${FENCE_LANGUAGE} title="...">-->.
- Plain HTML, CSS and JavaScript. fetch, XHR, WebSocket and form posts are blocked. Libraries only through <script src> from ${LIBRARY_HOSTS.slice(0, -1).join(", ")} or ${LIBRARY_HOSTS[LIBRARY_HOSTS.length - 1]}; fonts only from ${FONT_HOST}. Stay under 100 KB.
- The frame is sized to its content: no 100vh, no position: fixed, no inner scrolling.
- Colors only through the provided CSS variables, so the widget follows the theme: ${Object.values(THEME_VARIABLES).join(", ")}, and chart series ${SERIES_VARIABLES[0]} to ${SERIES_VARIABLES[SERIES_VARIABLES.length - 1]}. Never hardcode a color. Text is 13px by default and never below 11px.
- The theme may change while the widget is shown: window.paseoUi.theme says "light" or "dark", and window.paseoUi.onTheme(callback) is told of a change.
- Classes that already follow the theme: ${BASE_CLASSES.map((name) => `.${name}`).join(", ")}.
- Give the root element a unique id, and scope selectors and scripts to it.

Talking back:
- To continue with what the user picked (a drill-down, "explain this scenario"), call window.paseoUi.sendFollowUp({ prompt, title }) from a click handler. The user sees the prompt and confirms it before it is sent; your reply is the next message. The call only says the request reached the host: it does not say the user confirmed, so do not show it as sent.
- To remember the user's choices for later follow-ups, call window.paseoUi.setWidgetState({ model: {...}, view: {...} }) and restore from window.paseoUi.widgetState. Only the model part is shared with you.
- Web links: window.paseoUi.openExternal(href), or a normal <a href="https://...">.

Do not use it for a plain table (a Markdown table), a static diagram (a Mermaid block) or code the user asked to write into a file (a normal code block). Use it only when seeing or interacting materially helps, keep the explanation outside the block, and write the widget's own text in the user's language.`;
