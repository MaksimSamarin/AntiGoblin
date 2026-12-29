const STORAGE_KEY = "xkeen-manager-state-v7";
const APP_VERSION = "1.5.4";
let appliedStateSnapshot = null;
let currentApplyStep = "";
let appUpdateTimer = null;
let appUpdatePollingSince = 0;
let appUpdateActive = false;
let appUpdatePhase = "starting";
let devicePolicyInfo = null;
let devicePolicyBusy = false;
let devicePolicyDesired = null;

function interfaceText(key) {
  const strings = {
    ru: { details: "Дополнительные настройки профиля", dirty: "Есть неприменённые изменения",
      state: "Сохранение настроек…", outbounds: "Подготовка подключения…", "sing-box": "Обработка сервисов…", routing: "Применение маршрутов…",
      update: "Обновить AntiGoblin", checking: "Проверка обновлений…", latest: "Установлена актуальная версия",
      confirm: "Установить AntiGoblin {version}? На поддерживаемых роутерах обновится и Xray. VPN и панель могут ненадолго переподключиться.",
      updating: "Обновление AntiGoblin…", updated: "AntiGoblin обновлён. Перезагрузка панели…", failed: "Не удалось обновить AntiGoblin",
      unknown: "Версия не определена", timeout: "Обновление ещё выполняется. Перезагрузи панель, чтобы проверить статус.",
      all: "Весь трафик профиля", more: "ещё", domains: "Домены", ips: "IP-правила" },
    en: { details: "Additional profile settings", dirty: "There are unapplied changes",
      state: "Saving settings…", outbounds: "Preparing connection…", "sing-box": "Processing services…", routing: "Applying routes…",
      update: "Update AntiGoblin", checking: "Checking for updates…", latest: "The latest version is installed",
      confirm: "Install AntiGoblin {version} including Xray on supported routers? The VPN and panel may briefly reconnect during the update.",
      updating: "Updating AntiGoblin…", updated: "AntiGoblin updated. Reloading the panel…", failed: "AntiGoblin update failed",
      unknown: "Unknown version", timeout: "The update is still running. Reload the panel to check its status.",
      all: "All profile traffic", more: "more", domains: "Domains", ips: "IP rules" }
  };
  return strings[currentLang === "en" ? "en" : "ru"][key];
}

function devicePolicyText(key) {
  const ru = currentLang !== "en";
  const labels = {
    title: ru ? "VPN-группа по умолчанию" : "Default VPN group",
    help: ru ? "Подключать домашние устройства к xkeen автоматически. Исключение — no_vpn. Применяется сразу."
      : "Enroll home devices in xkeen automatically. no_vpn stays excluded. Applied immediately.",
    busy: ru ? "Применение политики устройств…" : "Applying device policy…",
    unavailable: ru ? "Не удалось прочитать политики роутера." : "Cannot read router policies.",
    ready: ru ? "Сначала добавьте ключ и сохраните настройки." : "Add a proxy key and save settings first.",
    dirty: ru ? "Сначала сохраните и примените изменения профиля." : "Save and apply profile changes first.",
    on: ru ? "Автоматическое подключение домашней сети включено." : "Automatic home network enrollment is enabled.",
    off: ru ? "Автоматическое подключение выключено. Индивидуальные политики сохраняются." : "Automatic enrollment is off. Individual policies are retained.",
    failed: ru ? "Не удалось изменить политику устройств" : "Cannot change device policy"
  };
  return labels[key];
}

function renderDevicePolicy() {
  const box = document.getElementById("defaultVpnPolicy");
  const status = document.getElementById("defaultVpnPolicyStatus");
  if (!box || !status) return;
  document.getElementById("defaultVpnPolicyLabel").textContent = devicePolicyText("title");
  document.getElementById("defaultVpnPolicyHelp").textContent = devicePolicyText("help");
  const dirty = appliedStateSnapshot !== null && JSON.stringify(state) !== appliedStateSnapshot;
  box.checked = devicePolicyBusy && devicePolicyDesired !== null ? devicePolicyDesired : devicePolicyInfo?.enabled === true;
  box.disabled = devicePolicyBusy || appUpdateActive || !!currentApplyStep || dirty || !devicePolicyInfo || (!box.checked && !devicePolicyInfo.ready);
  status.textContent = devicePolicyText(devicePolicyBusy ? "busy" : !devicePolicyInfo ? "unavailable" : dirty ? "dirty" : !box.checked && !devicePolicyInfo.ready ? "ready" : box.checked ? "on" : "off");
}

async function devicePolicyRequest(body) {
  const response = await fetchWithTimeout("./api/routing.cgi?kind=device-policy", body === undefined ?
    { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, 90000);
  const info = await parseResponseOrThrow(response);
  if (typeof info.enabled !== "boolean") throw new Error("Invalid device policy response");
  return info;
}

async function loadDevicePolicy() {
  try { devicePolicyInfo = await devicePolicyRequest(); }
  catch (error) { devicePolicyInfo = null; if (isAuthError(error)) showAuthOverlay(AUTH_LOGIN_HINT); }
  renderDevicePolicy();
}

async function changeDevicePolicy(event) {
  const enabled = event.target.checked;
  if (devicePolicyBusy || currentApplyStep || appUpdateActive || !devicePolicyInfo) { renderDevicePolicy(); return; }
  if (appliedStateSnapshot !== null && JSON.stringify(state) !== appliedStateSnapshot) { renderDevicePolicy(); return; }
  devicePolicyBusy = true;
  devicePolicyDesired = enabled;
  renderDevicePolicy();
  try {
    try { devicePolicyInfo = await devicePolicyRequest({ enabled }); }
    catch (error) {
      if (isAuthError(error)) throw error;
      // Keenetic can reset an HTTP connection while rebuilding its policies.
      let recovered = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          devicePolicyInfo = await devicePolicyRequest();
          if (devicePolicyInfo.enabled === enabled) { recovered = true; break; }
        } catch (retryError) { if (isAuthError(retryError)) throw retryError; }
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (!recovered) throw error;
    }
    showToast(devicePolicyText(devicePolicyInfo.enabled ? "on" : "off"), { kind: "success" });
  } catch (error) {
    if (isAuthError(error)) showAuthOverlay(AUTH_LOGIN_HINT);
    showToast(`${devicePolicyText("failed")}: ${error.message}`, { kind: "error", ttl: 8000 });
  } finally { devicePolicyBusy = false; devicePolicyDesired = null; renderDevicePolicy(); }
}

function renderApplyStatus() {
  renderDevicePolicy();
  const label = document.getElementById("applyStatus");
  if (!label) return;
  label.textContent = currentApplyStep ? interfaceText(currentApplyStep) :
    appliedStateSnapshot !== null && JSON.stringify(state) !== appliedStateSnapshot ? interfaceText("dirty") : "";
}

function renderGroupSummaries() {
  const profile = getActiveProfile();
  if (!profile) return;
  document.querySelectorAll(".group-card[data-group-id]").forEach((card) => {
    const group = profile.groups.find((item) => item.id === card.dataset.groupId);
    const row = card.querySelector(".group-summary");
    if (!group || !row) return;
    const services = (group.serviceIds || []).map((id) => AntiGoblinServices.get(id)?.name).filter(Boolean);
    const all = group.cidrs.includes("0.0.0.0/0") || (!group.domains.length && !group.cidrs.length);
    const items = all ? interfaceText("all") : services.length ? services.slice(0, 4).join(" · ") +
      (services.length > 4 ? ` · ${interfaceText("more")} ${services.length - 4}` : "") :
      `${interfaceText("domains")}: ${group.domains.length} · ${interfaceText("ips")}: ${group.cidrs.length}`;
    row.textContent = `${group.outboundTag === "bypass" ? T.trafficTypeBypass : T.trafficTypeVpn} · ${items}`;
  });
}

async function appUpdateRequest(action, body) {
  const response = await fetchWithTimeout(`./api/routing.cgi?kind=app-update-${action}`, body === undefined ?
    { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, 45000);
  const result = await parseResponseOrThrow(response);
  if (!result.currentVersion) throw new Error("application updater is not installed");
  return result;
}

function showAppUpdateProgress(info, visible) {
  const region = document.getElementById("appUpdateProgress");
  if (!region) return;
  const ru = currentLang !== "en";
  const phase = info.phase || "starting";
  const stages = ["starting", "downloading", "installing", "verifying"];
  const names = ru ? ["Подготовка", "Скачивание", "Установка", "Проверка"] : ["Preparing", "Downloading", "Installing", "Verifying"];
  const messages = {
    checking: ru ? ["Проверяем обновления…", "Запрашиваем последнюю стабильную версию."] : ["Checking for updates…", "Looking for the latest stable version."],
    core: ru ? ["Обновляем Xray…", "Проверяем совместимость ядра, конфигурацию и запуск VPN."] : ["Updating Xray…", "Checking core compatibility, configuration and VPN startup."],
    starting: ru ? ["Подготавливаем обновление…", "Запускаем обновление AntiGoblin."] : ["Preparing the update…", "Starting the AntiGoblin update."],
    downloading: ru ? ["Скачиваем новую версию…", "Роутер загружает и распаковывает файлы релиза."] : ["Downloading the new version…", "The router is downloading and unpacking the release."],
    installing: ru ? ["Устанавливаем обновление…", "Сохраняем настройки, устанавливаем файлы и перезапускаем службы. Этот этап может занять несколько минут."] : ["Installing the update…", "Saving settings, installing files and restarting services. This step may take a few minutes."],
    verifying: ru ? ["Проверяем результат…", "Проверяем установленную версию и доступность панели."] : ["Verifying the update…", "Checking the installed version and panel availability."],
    reconnecting: ru ? ["Переподключаемся к панели…", "Панель временно недоступна во время перезапуска. Продолжаем проверять статус обновления."] : ["Reconnecting to the panel…", "The panel is temporarily unavailable while restarting. Update status checks continue."],
    waiting: ru ? ["Обновление занимает больше времени…", "Продолжаем проверять статус. Можно обновить страницу, чтобы подключиться к выполняющемуся обновлению."] : ["The update is taking longer…", "Status checks continue. Reloading the page reconnects to the running update."],
    succeeded: ru ? ["Обновление завершено", "Новая версия установлена. Сейчас панель перезагрузится."] : ["Update complete", "The new version is installed. The panel will reload shortly."],
    failed: ru ? ["Не удалось завершить обновление", "Проверьте подключение и повторите попытку."] : ["Update did not complete", "Check the connection and retry."]
  };
  region.hidden = !visible;
  if (!visible) return;
  const text = messages[phase] || messages.starting;
  const title = document.getElementById("appUpdateProgressTitle");
  const detail = document.getElementById("appUpdateProgressDetail");
  const coreResults = {
    unsupported: ru ? "AntiGoblin обновлён. Для этой архитектуры сохранена прежняя версия Xray." : "AntiGoblin updated. Xray was kept on this architecture.",
    updated: ru ? "AntiGoblin и Xray обновлены. Перезагружаем панель…" : "AntiGoblin and Xray updated. Reloading…",
    current: ru ? "AntiGoblin обновлён. Xray уже актуален." : "AntiGoblin updated. Xray is already up to date."
  };
  const detailText = phase === "failed" && info.message ? info.message :
    phase === "succeeded" && coreResults[info.message] ? coreResults[info.message] : text[1];
  // Repeated status polls must not repeatedly announce identical live content.
  if (region.dataset.phase === phase && title.textContent === text[0] && detail.textContent === detailText) return;
  region.dataset.phase = phase;
  title.textContent = text[0];
  detail.textContent = detailText;
  const knownPhase = phase === "reconnecting" || phase === "waiting" ? appUpdatePhase : phase;
  const index = phase === "succeeded" ? 4 : phase === "checking" ? 0 : knownPhase === "core" ? 3 : Math.max(0, stages.indexOf(knownPhase));
  const list = document.getElementById("appUpdateProgressSteps");
  list.hidden = phase === "failed";
  list.setAttribute("aria-label", ru ? "Этапы обновления" : "Update steps");
  for (let i = 0; i < 4; i++) {
    const step = document.getElementById(`appUpdateStep${i}`);
    step.textContent = names[i];
    step.dataset.state = i < index ? "done" : i === index ? "current" : "next";
    if (i === index) step.setAttribute("aria-current", "step"); else step.removeAttribute("aria-current");
  }
}

function showAppUpdateState(info) {
  const button = document.getElementById("updateAppBtn");
  const version = document.getElementById("appVersion");
  if (!button || !version) return;
  version.textContent = info.currentVersion === "unknown" ? interfaceText("unknown") : `v${info.currentVersion}`;
  const wasActive = appUpdateActive;
  appUpdateActive = info.running === true;
  if (appUpdateActive && info.phase) appUpdatePhase = info.phase;
  showAppUpdateProgress(info, appUpdateActive || wasActive || appUpdatePollingSince > 0 || info.phase === "failed");
  button.disabled = appUpdateActive;
  button.textContent = interfaceText(appUpdateActive ? "updating" : "update");
  // Updating AntiGoblin files must not race with profile/configuration edits.
  const layout = document.querySelector(".layout");
  if (layout) layout.inert = appUpdateActive || !!currentApplyStep;
  els.saveApplyBtn.disabled = appUpdateActive || !!currentApplyStep;
  els.repairRuntimeBtn.disabled = appUpdateActive;
  els.importStateBtn.disabled = appUpdateActive;
  if (appUpdateActive && !appUpdateTimer) {
    if (!appUpdatePollingSince) appUpdatePollingSince = Date.now();
    appUpdateTimer = setTimeout(pollAppUpdate, 2000);
  }
}

async function pollAppUpdate() {
  appUpdateTimer = null;
  if (Date.now() - appUpdatePollingSince > 15 * 60 * 1000) {
    showAppUpdateProgress({ phase: "waiting" }, true);
  }
  try {
    const info = await appUpdateRequest("status");
    showAppUpdateState(info);
    if (info.running && Date.now() - appUpdatePollingSince > 15 * 60 * 1000) showAppUpdateProgress({ phase: "waiting" }, true);
    if (!info.running) {
      appUpdatePollingSince = 0;
      if (info.phase === "succeeded") {
        showToast(interfaceText("updated"), { kind: "success" });
        setTimeout(() => location.reload(), 1500);
      } else if (info.phase === "failed") {
        showToast(`${interfaceText("failed")}: ${info.message || ""}`, { kind: "error", ttl: 10000 });
      }
    }
  } catch (error) {
    if (isAuthError(error)) {
      appUpdatePollingSince = 0;
      showAuthOverlay(AUTH_LOGIN_HINT);
      return;
    }
    // uhttpd restarts during installation. Keep polling through that gap.
    showAppUpdateProgress({ phase: "reconnecting" }, true);
    appUpdateTimer = setTimeout(pollAppUpdate, 3000);
  }
}

async function updateApplication() {
  if (currentApplyStep || appUpdateActive) return;
  const button = document.getElementById("updateAppBtn");
  button.disabled = true;
  button.textContent = interfaceText("checking");
  showAppUpdateProgress({ phase: "checking" }, true);
  try {
    const info = await appUpdateRequest("check", {});
    showAppUpdateState(info);
    if (info.running) return;
    if (!info.updateAvailable) {
      showToast(`${interfaceText("latest")} (${info.currentVersion})`, { kind: "success" });
      return;
    }
    const confirmation = info.coreOnly
      ? (currentLang === "en" ? "Update Xray for the installed AntiGoblin version? VPN will briefly reconnect."
        : "Обновить Xray для установленной версии AntiGoblin? VPN ненадолго переподключится.")
      : interfaceText("confirm").replace("{version}", info.latestVersion);
    if (!window.confirm(confirmation)) return;
    if (currentApplyStep) return;
    showAppUpdateState({ ...info, running: true, phase: "starting" });
    const job = await appUpdateRequest("start", { confirm: true });
    showAppUpdateState(job);
  } catch (error) {
    // A lost start response does not prove the detached installer failed.
    if (appUpdateActive) {
      try {
        const info = await appUpdateRequest("status");
        showAppUpdateState(info);
        if (info.running) return;
      } catch { /* The panel may be restarting; the existing poll will retry. */ }
    }
    if (isAuthError(error)) showAuthOverlay(AUTH_LOGIN_HINT);
    showAppUpdateProgress({ phase: "failed", message: error.message }, true);
    showToast(`${interfaceText("failed")}: ${error.message}`, { kind: "error", ttl: 8000 });
  } finally {
    if (!appUpdateActive) { button.disabled = false; button.textContent = interfaceText("update"); }
  }
}

// Default timeout for router-side fetches. Without this, a stuck CGI
// (waiting on lock, dead nslookup, etc) freezes Save/Apply/Restart
// buttons in "disabled" state forever because `await response.json()`
// never resolves. Wraps fetch with AbortController — polyfills the
// browsers that don't support AbortSignal.timeout yet.
const ROUTER_FETCH_TIMEOUT_MS = 20000;
// GeoIP/GeoSite expansion parses ~27 MB of protobuf data in QuickJS before
// validating and replacing sing-box config. A real Giga takes ~23 seconds for
// a medium rule set, so the generic 20-second request limit is too short.
// Stay below uhttpd's 120-second CGI timeout while leaving room for slow flash.
const SINGBOX_APPLY_TIMEOUT_MS = 90000;

// Try to parse the response body as JSON. If the response is not-OK, throw
// a "HTTP N" error BEFORE attempting to parse — a 500 with an empty body
// otherwise produces the confusing "Unexpected end of JSON input" instead
// of the useful HTTP status. If the body parses to `{ok:false, error}`,
// honour that too.
async function parseResponseOrThrow(response) {
  if (!response.ok) {
    // Try to read the body for extra context, but don't rely on it being JSON.
    let extra = "";
    try {
      const raw = await response.text();
      if (raw) extra = ": " + raw.slice(0, 200);
    } catch { /* ignore */ }
    throw new Error(response.status === 401 ? AUTH_REQUIRED_MESSAGE : `HTTP ${response.status}${extra}`);
  }
  const text = await response.text();
  if (!text) throw new Error("empty response body");
  let payload;
  try { payload = JSON.parse(text); } catch (err) {
    throw new Error(`invalid JSON response: ${err.message}`);
  }
  if (payload && payload.ok === false) {
    throw new Error(payload.error || "backend returned ok:false");
  }
  return payload;
}

function fetchWithTimeout(url, init, timeoutMs) {
  const ms = typeof timeoutMs === "number" ? timeoutMs : ROUTER_FETCH_TIMEOUT_MS;
  const opts = init ? { ...init } : {};
  // Respect a caller-provided signal by racing; otherwise create our own.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  if (opts.signal) {
    const outer = opts.signal;
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", () => controller.abort(), { once: true });
  }
  opts.signal = controller.signal;
  return fetch(url, opts).catch((error) => {
    if (timedOut) throw new Error(`request timed out after ${Math.ceil(ms / 1000)}s`);
    throw error;
  }).finally(() => clearTimeout(timer));
}
const LANGUAGE_KEY = "xkeen-manager-lang-v1";
const STATE_URL = "./api/routing.cgi?kind=state";
const OUTBOUNDS_URL = "./api/routing.cgi?kind=outbounds";
const SINGBOX_URL = "./api/routing.cgi?kind=singbox";
const PROBE_URL = "./api/routing.cgi?kind=probe";
const REPAIR_URL = "./api/routing.cgi?kind=repair-runtime";
const LOGIN_URL = "./api/routing.cgi?kind=login";
const LOGOUT_URL = "./api/routing.cgi?kind=logout";
const LIVE_ROUTING_URL = "./api/routing.cgi";
const HEALTH_URL = "./api/routing.cgi?kind=health";
const LOGS_URL = "./api/routing.cgi?kind=logs";
const RESTART_SVC_URL = "./api/routing.cgi?kind=restart-svc";
const STACK_INFO_URL = "./api/routing.cgi?kind=stack-info";
const GEODATA_STATUS_URL = "./api/routing.cgi?kind=geodata-status";
const GEODATA_UPDATE_URL = "./api/routing.cgi?kind=geodata-update";
const MUX_MODES = new Set(["off", "xudp"]);
const MUX_UDP443_MODES = new Set(["reject", "skip", "allow"]);

const LOCALES = {
  ru: {
    documentTitle: "AntiGoblin",
    authTitle: "\u0412\u0445\u043e\u0434 \u0432 \u043f\u0430\u043d\u0435\u043b\u044c",
    authLead: "\u0412\u043e\u0439\u0434\u0438 \u043b\u043e\u0433\u0438\u043d\u043e\u043c \u0438 \u043f\u0430\u0440\u043e\u043b\u0435\u043c \u043e\u0442 \u0432\u0435\u0431-\u0438\u043d\u0442\u0435\u0440\u0444\u0435\u0439\u0441\u0430 Keenetic.",
    authLoginLabel: "\u041b\u043e\u0433\u0438\u043d",
    authPasswordLabel: "\u041f\u0430\u0440\u043e\u043b\u044c",
    authSubmit: "\u0412\u043e\u0439\u0442\u0438",
    authSubmitting: "\u0412\u0445\u043e\u0434...",
    heroTitle: "\u041f\u0430\u043d\u0435\u043b\u044c \u0443\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u0438\u044f XKeen/xray",
    heroLead: "\u0423\u043f\u0440\u0430\u0432\u043b\u044f\u0439 \u043f\u0440\u043e\u0444\u0438\u043b\u044f\u043c\u0438, \u0433\u0440\u0443\u043f\u043f\u0430\u043c\u0438 \u0438 VLESS-\u043a\u043e\u043d\u0444\u0438\u0433\u043e\u043c \u0434\u043b\u044f XKeen/xray \u0432 \u043e\u0434\u043d\u043e\u0439 \u043f\u0430\u043d\u0435\u043b\u0438.",
    langLabel: "Language",
    profileKicker: "\u0411\u0430\u0437\u043e\u0432\u044b\u0435 \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438",
    profileTitle: "\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438 \u043f\u0440\u043e\u0444\u0438\u043b\u044f",
    activeProfileLabel: "\u0410\u043a\u0442\u0438\u0432\u043d\u044b\u0439 \u043f\u0440\u043e\u0444\u0438\u043b\u044c",
    profileNameLabel: "\u041d\u0430\u0437\u0432\u0430\u043d\u0438\u0435 \u043d\u0430\u0431\u043e\u0440\u0430",
    domainStrategyLabel: "\u0421\u0442\u0440\u0430\u0442\u0435\u0433\u0438\u044f \u0434\u043e\u043c\u0435\u043d\u043e\u0432",
    fallbackLabel: "\u041c\u0430\u0440\u0448\u0440\u0443\u0442 \u043f\u043e \u0443\u043c\u043e\u043b\u0447\u0430\u043d\u0438\u044e",
    trafficTypeLabel: "\u041d\u0430\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u0438\u0435",
    trafficTypeVpn: "\u0427\u0435\u0440\u0435\u0437 VPN",
    trafficTypeBypass: "\u041c\u0438\u043c\u043e VPN",
    proxyTitle: "\u041a\u043e\u043d\u0444\u0438\u0433 \u043f\u0440\u043e\u043a\u0441\u0438",
    proxyUrlLabel: "VLESS / VMess / Hy2 / MASQUE URI",
    proxyAddressLabel: "\u0421\u0435\u0440\u0432\u0435\u0440",
    proxyPortLabel: "\u041f\u043e\u0440\u0442",
    muxKicker: "Mux / XUDP",
    muxTitle: "Mux режим",
    muxModeLabel: "Режим",
    muxUdp443Label: "UDP/443",
    muxXudpConcurrencyLabel: "XUDP concurrency",
    muxModeOff: "Off",
    muxModeXudp: "XUDP only",
    previewKicker: "\u041f\u0440\u0435\u0434\u043f\u0440\u043e\u0441\u043c\u043e\u0442\u0440",
    previewTitle: "\u0418\u0442\u043e\u0433\u043e\u0432\u044b\u0439 routing.json",
    groupsKicker: "\u0413\u0440\u0443\u043f\u043f\u044b",
    groupsTitle: "\u041f\u0440\u0430\u0432\u0438\u043b\u0430 \u0442\u0440\u0430\u0444\u0438\u043a\u0430",
    importBtn: "\u0418\u043c\u043f\u043e\u0440\u0442",
    exportBtn: "\u0421\u043a\u0430\u0447\u0430\u0442\u044c",
    repairBtn: "\u0420\u0435\u0441\u0442\u0430\u0440\u0442",
    saveApplyBtn: "\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c \u0438 \u043f\u0440\u0438\u043c\u0435\u043d\u0438\u0442\u044c",
    logoutBtn: "\u0412\u044b\u0439\u0442\u0438",
    addProfileBtn: "\u041d\u043e\u0432\u044b\u0439",
    duplicateProfileBtn: "\u0414\u0443\u0431\u043b\u0438\u0440\u043e\u0432\u0430\u0442\u044c",
    removeProfileBtn: "\u0423\u0434\u0430\u043b\u0438\u0442\u044c",
    saveStateBtn: "\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c",
    importProxyBtn: "\u0418\u043c\u043f\u043e\u0440\u0442 vless://",
    probeProxyBtn: "\u041f\u0440\u043e\u0432\u0435\u0440\u0438\u0442\u044c",
    addGroupBtn: "\u0414\u043e\u0431\u0430\u0432\u0438\u0442\u044c \u0433\u0440\u0443\u043f\u043f\u0443",
    profileName: "\u041f\u0440\u043e\u0444\u0438\u043b\u044c 1",
    defaultProfileName: "\u041f\u0440\u043e\u0444\u0438\u043b\u044c",
    fallbackNote: "\u0420\u0435\u0437\u0435\u0440\u0432\u043d\u043e\u0435 \u0441\u043e\u0441\u0442\u043e\u044f\u043d\u0438\u0435, \u0435\u0441\u043b\u0438 state \u043d\u0435 \u0437\u0430\u0433\u0440\u0443\u0437\u0438\u043b\u0441\u044f",
    copied: "\u0421\u043a\u043e\u043f\u0438\u0440\u043e\u0432\u0430\u043d\u043e",
    imported: "\u0418\u043c\u043f\u043e\u0440\u0442 \u0438\u0437 xray routing",
    noGroups: "\u041d\u0435\u0442 \u0433\u0440\u0443\u043f\u043f. \u041d\u0430\u0436\u043c\u0438 \"\u0414\u043e\u0431\u0430\u0432\u0438\u0442\u044c \u0433\u0440\u0443\u043f\u043f\u0443\".",
    newGroup: "\u041d\u043e\u0432\u0430\u044f \u0433\u0440\u0443\u043f\u043f\u0430",
    active: "\u0410\u043a\u0442\u0438\u0432\u043d\u0430",
    remove: "\u0423\u0434\u0430\u043b\u0438\u0442\u044c",
    comment: "\u041a\u043e\u043c\u043c\u0435\u043d\u0442\u0430\u0440\u0438\u0439",
    commentPlaceholder: "\u041d\u0430\u043f\u0440\u0438\u043c\u0435\u0440: Copilot / Telegram / AI",
    domains: "\u0414\u043e\u043c\u0435\u043d\u044b / GeoSite",
    cidr: "CIDR / GeoIP",
    geodataTitle: "GeoIP / GeoSite",
    geodataChecking: "\u041f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 Geo-\u0431\u0430\u0437...",
    geodataMissing: "\u0411\u0430\u0437\u044b \u043d\u0435 \u0443\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d\u044b",
    geodataReadyFmt: "\u0423\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d\u044b: GeoIP {geoip}, GeoSite {geosite}; \u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435 \u0440\u0430\u0437 \u0432 7 \u0434\u043d\u0435\u0439",
    geodataHint: "geoip:google \u0432 CIDR, geosite:youtube \u0432 \u0434\u043e\u043c\u0435\u043d\u0430\u0445",
    geodataUpdate: "\u041e\u0431\u043d\u043e\u0432\u0438\u0442\u044c Geo-\u0431\u0430\u0437\u044b",
    geodataUpdating: "\u0417\u0430\u0433\u0440\u0443\u0437\u043a\u0430 \u0438 \u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0430...",
    geodataUpdated: "Geo-\u0431\u0430\u0437\u044b \u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u044b",
    geodataFailed: "\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u043e\u0431\u043d\u043e\u0432\u0438\u0442\u044c Geo-\u0431\u0430\u0437\u044b",
    currentState: "\u0422\u0435\u043a\u0443\u0449\u0438\u0439 state \u0441 \u0440\u043e\u0443\u0442\u0435\u0440\u0430",
    groups: "\u0413\u0440\u0443\u043f\u043f",
    activeGroups: "\u0410\u043a\u0442\u0438\u0432\u043d\u044b\u0445",
    vpnDomains: "VPN-\u0434\u043e\u043c\u0435\u043d\u043e\u0432",
    bypassDomains: "\u041c\u0438\u043c\u043e VPN",
    cidrShort: "CIDR",
    bypassGroupName: "\u041c\u0438\u043c\u043e VPN",
    profileAdded: "\u041d\u043e\u0432\u044b\u0439 \u043f\u0440\u043e\u0444\u0438\u043b\u044c",
    profileCopySuffix: " \u043a\u043e\u043f\u0438\u044f",
    saveApplyDone: "\u0421\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u043e \u0438 \u043f\u0440\u0438\u043c\u0435\u043d\u0435\u043d\u043e",
    saveStateDone: "\u041f\u0440\u043e\u0444\u0438\u043b\u044c \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d",
    // Subscription form / list / actions
    subUrlEmpty: "URL \u043d\u0435 \u0437\u0430\u043f\u043e\u043b\u043d\u0435\u043d",
    subUrlNeedHttps: "URL \u0434\u043e\u043b\u0436\u0435\u043d \u043d\u0430\u0447\u0438\u043d\u0430\u0442\u044c\u0441\u044f \u0441 https://",
    subRefreshingFmt: "\u041e\u0431\u043d\u043e\u0432\u043b\u044f\u044e \u00ab{name}\u00bb\u2026",
    subEmpty: "\u043f\u043e\u0434\u043f\u0438\u0441\u043a\u0430 \u043f\u0443\u0441\u0442\u0430",
    subCancelled: "\u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435 \u043e\u0442\u043c\u0435\u043d\u0435\u043d\u043e (\u043f\u043e\u0434\u043f\u0438\u0441\u043a\u0430 \u0441\u043d\u044f\u0442\u0430)",
    noSubscriptions: "\u041d\u0435\u0442 \u043f\u043e\u0434\u043f\u0438\u0441\u043e\u043a",
    noManualKeys: "\u041d\u0435\u0442 \u0440\u0443\u0447\u043d\u044b\u0445 \u043a\u043b\u044e\u0447\u0435\u0439",
    confirmDeleteKey: "\u0423\u0434\u0430\u043b\u0438\u0442\u044c \u044d\u0442\u043e\u0442 \u043a\u043b\u044e\u0447?",
    confirmDeleteSubFmt: "\u0423\u0434\u0430\u043b\u0438\u0442\u044c \u043f\u043e\u0434\u043f\u0438\u0441\u043a\u0443 \u00ab{name}\u00bb \u0438 \u0432\u0441\u0435 \u0435\u0451 \u043a\u043b\u044e\u0447\u0438?",
    subRevealHint: "\u041f\u043e\u043a\u0430\u0437\u0430\u0442\u044c URL \u2014 \u043a\u043d\u043e\u043f\u043a\u0430 \ud83d\udc41",
    // UX helpers
    panelCollapseAria: "\u0421\u0432\u0435\u0440\u043d\u0443\u0442\u044c/\u0440\u0430\u0437\u0432\u0435\u0440\u043d\u0443\u0442\u044c",
    cidrPlaceholder: "geoip:google\n# 0.0.0.0/0 \u2014 \u0432\u0435\u0441\u044c IPv4",
    // Exit-IP
    exitDirect: "\u043f\u0440\u044f\u043c\u043e\u0439 ({ip}) \u2014 \u0434\u043e\u0431\u0430\u0432\u044c api.ipify.org \u0432 VPN-\u0433\u0440\u0443\u043f\u043f\u0443",
    exitError: "\u043e\u0448\u0438\u0431\u043a\u0430",
    exitVpnPrefix: "VPN:",
    // Persist
    persistQuotaError: "\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u0441\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c state \u0432 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0435 ({name}). \u042d\u043a\u0441\u043f\u043e\u0440\u0442\u0438\u0440\u0443\u0439 state \u0438 \u043e\u0447\u0438\u0441\u0442\u0438 \u0441\u0442\u0430\u0440\u044b\u0435 \u0431\u044d\u043a\u0430\u043f\u044b.",
    // Save & apply stepwise error
    saveApplyFailedStepFmt: "{msg} \u043d\u0430 \u0448\u0430\u0433\u0435 {step}: {err}",
    // Multi-key panel (HTML + JS)
    proxyPanelTitle: "\u041f\u043e\u0434\u043f\u0438\u0441\u043a\u0438 \u0438 \u043a\u043b\u044e\u0447\u0438",
    subsHeading: "\u041f\u043e\u0434\u043f\u0438\u0441\u043a\u0438",
    manualKeysHeading: "\u0420\u0443\u0447\u043d\u044b\u0435 \u043a\u043b\u044e\u0447\u0438",
    activeKeyHeading: "\u0410\u043a\u0442\u0438\u0432\u043d\u044b\u0439 \u043a\u043b\u044e\u0447",
    addManualKeyBtn: "+ \u0420\u0443\u0447\u043d\u043e\u0439 \u043a\u043b\u044e\u0447",
    addSubscriptionBtn: "+ \u041f\u043e\u0434\u043f\u0438\u0441\u043a\u0430",
    probeActiveBtn: "\u041f\u0440\u043e\u0432\u0435\u0440\u0438\u0442\u044c \u0430\u043a\u0442\u0438\u0432\u043d\u044b\u0439",
    manualKeyFormTitleNew: "\u041d\u043e\u0432\u044b\u0439 \u043a\u043b\u044e\u0447",
    manualKeyFormTitleEdit: "\u0420\u0435\u0434\u0430\u043a\u0442\u0438\u0440\u043e\u0432\u0430\u0442\u044c \u043a\u043b\u044e\u0447",
    parseUriBtn: "\u0420\u0430\u0441\u043f\u0430\u0440\u0441\u0438\u0442\u044c URI \u0432 \u043f\u043e\u043b\u044f",
    keyNameLabel: "\u0418\u043c\u044f \u043a\u043b\u044e\u0447\u0430",
    keyNamePlaceholder: "My VPN",
    advancedFieldsSummary: "\u0420\u0430\u0441\u0448\u0438\u0440\u0435\u043d\u043d\u044b\u0435 \u043f\u043e\u043b\u044f (\u0437\u0430\u043f\u043e\u043b\u043d\u044f\u044e\u0442\u0441\u044f \u0430\u0432\u0442\u043e\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438)",
    saveBtn: "\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c",
    cancelBtn: "\u041e\u0442\u043c\u0435\u043d\u0430",
    newSubTitle: "\u041d\u043e\u0432\u0430\u044f \u043f\u043e\u0434\u043f\u0438\u0441\u043a\u0430",
    subNameLabel: "\u0418\u043c\u044f",
    subNamePlaceholder: "My subscription",
    subUrlLabel: "URL (\u0442\u043e\u043b\u044c\u043a\u043e https://)",
    saveSubscriptionBtn: "\u0417\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044c \u0438 \u0441\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c",
    // Cards / status
    manualKeySrc: "\u0440\u0443\u0447\u043d\u043e\u0439",
    keyEditBtn: "\u0418\u0437\u043c.",
    urlHideTitle: "\u0421\u043a\u0440\u044b\u0442\u044c URL",
    urlShowTitle: "\u041f\u043e\u043a\u0430\u0437\u0430\u0442\u044c URL",
    urlCopyTitle: "\u0421\u043a\u043e\u043f\u0438\u0440\u043e\u0432\u0430\u0442\u044c URL",
    subCopiedFmt: "URL \u00ab{name}\u00bb \u0441\u043a\u043e\u043f\u0438\u0440\u043e\u0432\u0430\u043d",
    subCopyManual: "\u0421\u043a\u043e\u043f\u0438\u0440\u0443\u0439 URL \u0432\u0440\u0443\u0447\u043d\u0443\u044e:",
    subNoConfigs: "\u041f\u043e\u0434\u043f\u0438\u0441\u043a\u0430 \u043d\u0435 \u0441\u043e\u0434\u0435\u0440\u0436\u0438\u0442 \u0440\u0430\u0441\u043f\u043e\u0437\u043d\u0430\u043d\u043d\u044b\u0445 \u043a\u043b\u044e\u0447\u0435\u0439",
    subLoading: "\u0417\u0430\u0433\u0440\u0443\u0436\u0430\u044e\u2026",
    subLoadedFmt: "\u0417\u0430\u0433\u0440\u0443\u0436\u0435\u043d\u043e {n} \u043a\u043b\u044e\u0447(\u0435\u0439){errPart}",
    subLoadedErrPart: ", \u043e\u0448\u0438\u0431\u043e\u043a: {n}",
    subKeysNoneAddFirst: "\u0421\u043d\u0430\u0447\u0430\u043b\u0430 \u0434\u043e\u0431\u0430\u0432\u044c \u0445\u043e\u0442\u044f \u0431\u044b \u043e\u0434\u0438\u043d \u043a\u043b\u044e\u0447.",
    keysPluralForms: { one: "\u043a\u043b\u044e\u0447", few: "\u043a\u043b\u044e\u0447\u0430", many: "\u043a\u043b\u044e\u0447\u0435\u0439", other: "\u043a\u043b\u044e\u0447\u0435\u0439" },
    subRefreshBtn: "\u21bb \u041e\u0431\u043d\u043e\u0432\u0438\u0442\u044c",
    subHwid: "Отправлять ID роутера (X-HWID)",
    subHwidHint: "Провайдер может засчитать роутер как отдельное устройство. Используйте прямой HTTPS-адрес подписки.",
    subHwidSave: "Для автообновления нажмите «Сохранить» в дополнительных настройках профиля.",
    subHwidShow: "Показать ID",
    subHwidHide: "Скрыть ID",
    subHwidError: "Не удалось получить ID роутера.",
    subAutoRefresh: "\u0410\u0432\u0442\u043e\u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435, 6 \u0447",
    subAutoFailover: "\u0421\u043c\u0435\u043d\u0438\u0442\u044c, \u0435\u0441\u043b\u0438 \u0441\u0435\u0440\u0432\u0435\u0440 \u043f\u0440\u043e\u043f\u0430\u043b / \u043d\u0435 \u0440\u0430\u0431\u043e\u0442\u0430\u0435\u0442",
    subAutoRefreshEnabled: "\u0410\u0432\u0442\u043e\u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435 \u0432\u043a\u043b\u044e\u0447\u0435\u043d\u043e. \u041d\u0430\u0436\u043c\u0438 \u00ab\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c\u00bb, \u0447\u0442\u043e\u0431\u044b \u043f\u0435\u0440\u0435\u0434\u0430\u0442\u044c \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0443 \u0440\u043e\u0443\u0442\u0435\u0440\u0443.",
    subRefreshAddedFmt: "+{n} \u043d\u043e\u0432\u044b\u0445",
    subRefreshKeptFmt: "~{n} \u0431\u0435\u0437 \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u0438\u0439",
    subRefreshRemovedFmt: "\u2212{n} \u0443\u0434\u0430\u043b\u0451\u043d\u043e",
    subRefreshNoChanges: "\u0431\u0435\u0437 \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u0438\u0439",
    manualKeyMissingFmt: "\u041d\u0435 \u0445\u0432\u0430\u0442\u0430\u0435\u0442: {fields}. \u0417\u0430\u043f\u043e\u043b\u043d\u0438 \u043f\u043e\u043b\u044f \u0438\u043b\u0438 \u0432\u0441\u0442\u0430\u0432\u044c vless:// / vmess:// / hysteria2:// / masque:// URI.",
    fieldAddress: "\u0430\u0434\u0440\u0435\u0441",
    fieldUUID: "UUID",
    fieldPassword: "\u043f\u0430\u0440\u043e\u043b\u044c",
    fieldPortRange: "\u043f\u043e\u0440\u0442 (1..65535)",
    stackSecondsFmt: "{n} \u0441\u0435\u043a",
    subActiveResetToFmt: " \u00b7 \u0430\u043a\u0442\u0438\u0432\u043d\u044b\u0439 \u0441\u0431\u0440\u043e\u0448\u0435\u043d \u043d\u0430 \u00ab{name}\u00bb",
    subActiveResetPlain: " \u00b7 \u0430\u043a\u0442\u0438\u0432\u043d\u044b\u0439 \u0441\u0431\u0440\u043e\u0448\u0435\u043d",
    // last-fetched relative time
    fetchJustNow: "\u0442\u043e\u043b\u044c\u043a\u043e \u0447\u0442\u043e",
    fetchMinAgoFmt: "{n} \u043c\u0438\u043d \u043d\u0430\u0437\u0430\u0434",
    fetchHourAgoFmt: "{n} \u0447 \u043d\u0430\u0437\u0430\u0434",
    fetchDayAgoFmt: "{n} \u0434 \u043d\u0430\u0437\u0430\u0434",
    fetchNever: "\u043d\u0435 \u0437\u0430\u0433\u0440\u0443\u0436\u0430\u043b\u0430\u0441\u044c",
    // login validation
    loginRequiredFill: "\u0417\u0430\u043f\u043e\u043b\u043d\u0438 \u043b\u043e\u0433\u0438\u043d \u0438 \u043f\u0430\u0440\u043e\u043b\u044c",
    repairDone: "\u0420\u0435\u0441\u0442\u0430\u0440\u0442 \u0432\u044b\u043f\u043e\u043b\u043d\u0435\u043d",
    importStateTitle: "\u0417\u0430\u0433\u0440\u0443\u0436\u0430\u0435\u0442 state-\u0444\u0430\u0439\u043b \u0441 \u043f\u0440\u043e\u0444\u0438\u043b\u044f\u043c\u0438 \u0438 \u0433\u0440\u0443\u043f\u043f\u0430\u043c\u0438.",
    exportStateTitle: "\u0421\u043a\u0430\u0447\u0438\u0432\u0430\u0435\u0442 state-\u0444\u0430\u0439\u043b \u0441 \u0442\u0435\u043a\u0443\u0449\u0438\u043c\u0438 \u043f\u0440\u043e\u0444\u0438\u043b\u044f\u043c\u0438 \u0438 \u0433\u0440\u0443\u043f\u043f\u0430\u043c\u0438.",
    saveStateTitle: "\u0421\u043e\u0445\u0440\u0430\u043d\u044f\u0435\u0442 state \u043d\u0430 \u0440\u043e\u0443\u0442\u0435\u0440\u0435 \u0431\u0435\u0437 \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u0438\u044f xray \u0438 \u0431\u0435\u0437 \u043f\u0440\u0438\u043c\u0435\u043d\u0435\u043d\u0438\u044f \u043c\u0430\u0440\u0448\u0440\u0443\u0442\u0438\u0437\u0430\u0446\u0438\u0438.",
    saveApplyTitle: "\u0421\u043e\u0445\u0440\u0430\u043d\u044f\u0435\u0442 state \u043d\u0430 \u0440\u043e\u0443\u0442\u0435\u0440\u0435, \u0433\u0435\u043d\u0435\u0440\u0438\u0440\u0443\u0435\u0442 05_routing.json, \u0434\u0435\u043b\u0430\u0435\u0442 backup \u0438 \u043f\u0435\u0440\u0435\u0437\u0430\u043f\u0443\u0441\u043a\u0430\u0435\u0442 xray.",
    repairTitle: "\u041f\u0435\u0440\u0435\u0441\u043e\u0431\u0438\u0440\u0430\u0435\u0442 runtime XKeen/xray: \u0446\u0435\u043f\u043e\u0447\u043a\u0443 xkeen \u0438 \u043f\u0440\u043e\u0446\u0435\u0441\u0441 xray.",
    importProxyTitle: "Импорт ссылки VLESS, VMess, Hy2 или MASQUE",
    probeProxyTitle: "Для XHTTP, MASQUE и Hy2 проверяет HTTPS через применённый туннель. Для остальных ключей проверяет TCP.",
    authRequiredMessage: "Сессия роутера недоступна. Войди снова.",
    authLoginHint: "Введи логин и пароль от веб-панели роутера. Можно также войти в соседней вкладке и вернуться сюда.",
    authRouter: "Открыть роутер",
    authRejected: "Роутер отклонил вход. Проверь логин и пароль.",
    authUnavailable: "Не удалось проверить вход. Проверь подключение к роутеру и попробуй ещё раз.",
    loginImported: "VLESS URL \u0438\u043c\u043f\u043e\u0440\u0442\u0438\u0440\u043e\u0432\u0430\u043d",
    importError: "\u041e\u0448\u0438\u0431\u043a\u0430 \u0438\u043c\u043f\u043e\u0440\u0442\u0430",
    partialSubscription: "Часть ссылок не распознана. Предыдущий список ключей сохранён.",
    invalidIdentity: "Некорректный профиль или повтор rimeId. Список сохранён без изменений.",
    staleActive: "Активный ключ исчез из подписки. Сохранён последний вариант.",
    masqueDisabled: "MASQUE недоступен. Проверь ядро Xray.",
    tunnelVerified: "Туннель работает",
    probeAvailable: "TCP {address}:{port} \u0434\u043e\u0441\u0442\u0443\u043f\u0435\u043d{ipPart}",
    probeFailed: "\u041f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 \u043d\u0435 \u043f\u0440\u043e\u0448\u043b\u0430",
    probeError: "\u041e\u0448\u0438\u0431\u043a\u0430 \u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0438",
    invalidLogin: "\u041e\u0448\u0438\u0431\u043a\u0430 \u0432\u0445\u043e\u0434\u0430",
    logoutDone: "\u0421\u0435\u0441\u0441\u0438\u044f \u0437\u0430\u0432\u0435\u0440\u0448\u0435\u043d\u0430. \u0412\u043e\u0439\u0434\u0438 \u0441\u043d\u043e\u0432\u0430 \u043b\u043e\u0433\u0438\u043d\u043e\u043c \u0438 \u043f\u0430\u0440\u043e\u043b\u0435\u043c Keenetic.",
    logoutTitle: "\u0417\u0430\u0432\u0435\u0440\u0448\u0430\u0435\u0442 \u0441\u0435\u0441\u0441\u0438\u044e UI \u0438 \u0432\u043e\u0437\u0432\u0440\u0430\u0449\u0430\u0435\u0442 \u044d\u043a\u0440\u0430\u043d \u0432\u0445\u043e\u0434\u0430.",
    loginRequired: "\u0417\u0430\u043f\u043e\u043b\u043d\u0438 \u043b\u043e\u0433\u0438\u043d \u0438 \u043f\u0430\u0440\u043e\u043b\u044c",
    invalidVlessUrl: "\u041d\u0443\u0436\u043d\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0432\u0438\u0434\u0430 vless://...",
    invalidRealitySecurity: "\u041e\u0436\u0438\u0434\u0430\u043b\u0441\u044f security=reality",
    needOneProfile: "Need at least one profile",
    repairFailed: "Restart failed",
    saveStateFailed: "Save profile failed",
    saveApplyFailed: "Save/apply failed",
    stateFetchFailed: "state fetch failed",
    outboundsFetchFailed: "outbounds fetch failed",
    routerSessionRequired: "router ui authorization required",
    healthKicker: "Состояние",
    healthTitle: "Здоровье и логи",
    healthRefreshBtn: "Обновить",
    healthRunning: "работает",
    healthStopped: "остановлен",
    healthCheckTproxy: "Правило TPROXY в конце mangle PREROUTING",
    healthCheckIpRule: "ip rule с маской 0x111/0x111",
    healthCheckUdpIpset: "ipset xkeen_udp_route существует",
    healthCheckBypassIpset: "ipset xkeen_bypass существует",
    healthCheckPass: "ок",
    healthCheckFail: "сбой",
    healthCheckNa: "не нужно",
    healthFetchFailed: "Не удалось загрузить статус",
    restartXrayBtn: "↻ xray",
    restartSingboxBtn: "↻ sing-box",
    restartSelfhealBtn: "↻ self-heal",
    restartSvcDone: "Перезапуск выполнен",
    restartSvcFailed: "Ошибка перезапуска",
    logsSelectLabel: "Лог",
    logsLinesLabel: "Строк",
    loadLogsBtn: "Загрузить",
    logsLoadFailed: "Не удалось загрузить лог",
    logsEmpty: "(лог пуст)",
    logsCopyBtn: "Скопировать",
    logsCopiedDone: "Скопировано",
    dedupDomainsRemoved: "Убрано лишних доменов: {n} (покрыты родительским)",
    dedupCidrsRemoved: "Убрано лишних IP/CIDR: {n} (покрыты более широкой сетью)",
    importRoutesBtn: "\u0418\u043c\u043f\u043e\u0440\u0442 JSON / \u0441\u043f\u0438\u0441\u043a\u0430",
    importRoutesDone: "\u0418\u043c\u043f\u043e\u0440\u0442: {domains} \u0434\u043e\u043c\u0435\u043d\u043e\u0432, {cidrs} IP/CIDR",
    importRoutesEmpty: "\u0412 \u0444\u0430\u0439\u043b\u0435 \u043d\u0435\u0442 \u0440\u0430\u0441\u043f\u043e\u0437\u043d\u0430\u043d\u043d\u044b\u0445 \u0434\u043e\u043c\u0435\u043d\u043e\u0432 \u0438\u043b\u0438 IPv4/CIDR",
    importRoutesFailed: "\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u043f\u0440\u043e\u0447\u0438\u0442\u0430\u0442\u044c \u0441\u043f\u0438\u0441\u043e\u043a: {error}",
    stackInfoFetchFailed: "Не удалось загрузить параметры стека",
    stackVersions: "Версии",
    stackXrayVer: "xray", stackSingboxVer: "sing-box", stackKernel: "ядро", stackUptime: "uptime",
    stackVpnSection: "VPN",
    stackVpnHost: "сервер", stackVpnExitIp: "exit IP", stackVpnSni: "TLS / Reality SNI",
    stackNetSection: "Сеть",
    stackWanIface: "WAN-интерфейс", stackWanIp: "WAN IP", stackGw: "default gateway", stackLan: "LAN сеть",
    stackXkeenSection: "xkeen",
    stackPolicy: "Keenetic policy", stackMark: "mark", stackTproxyPort: "TPROXY UDP", stackRedirectPort: "REDIRECT TCP", stackSsRelay: "SS-relay",
    stackRuntimeSection: "Runtime",
    stackSelfhealInterval: "интервал self-heal", stackLogRotate: "ротация логов", stackLogRotateValue: "раз в сутки", stackBackupRetention: "хранение бэкапов", stackBackupRetentionValue: "{n} последних копий", stackFdThresh: "FD warn / critical",
    stackResourcesSection: "Ресурсы",
    stackMem: "память", stackDisk: "диск", stackConntrack: "conntrack", stackXrayFd: "xray FD",
    stackCopyHint: "Кликни — скопировать",
    toastSvcRestarting: "Перезапуск {svc}…",
    toastSvcRestarted: "{svc} перезапущен",
    toastSvcRestartFailed: "Ошибка перезапуска {svc}: {error}",
    toastRepairing: "Перестройка runtime…",
    toastSavingState: "Сохранение профиля…",
    toastSavingApplying: "Сохранение и применение…",
    toastProbing: "Проверка {addr}:{port}…",
    toastInvalidDomains: "Удалены не-домены/GeoSite: {list}",
    toastInvalidCidrs: "Удалены не-IP/CIDR/GeoIP: {list}",
    ipsetUdpLabel: "UDP route ipset",
    ipsetBypassLabel: "Bypass ipset"
  },
  en: {
    documentTitle: "AntiGoblin",
    authTitle: "Sign In",
    authLead: "Use your Keenetic web UI username and password to access the panel.",
    authLoginLabel: "Username",
    authPasswordLabel: "Password",
    authSubmit: "Sign in",
    authSubmitting: "Signing in...",
    heroTitle: "XKeen/xray Control Panel",
    heroLead: "Manage profiles, groups, and VLESS config for XKeen/xray in one panel.",
    langLabel: "Language",
    profileKicker: "Profile setup",
    profileTitle: "Profile settings",
    activeProfileLabel: "Active profile",
    profileNameLabel: "Profile name",
    domainStrategyLabel: "Domain strategy",
    fallbackLabel: "Default route",
    trafficTypeLabel: "Direction",
    trafficTypeVpn: "Through VPN",
    trafficTypeBypass: "Outside VPN",
    proxyTitle: "Proxy config",
    proxyUrlLabel: "VLESS / VMess / Hy2 / MASQUE URI",
    proxyAddressLabel: "Server",
    proxyPortLabel: "Port",
    muxKicker: "Mux / XUDP",
    muxTitle: "Mux mode",
    muxModeLabel: "Mode",
    muxUdp443Label: "UDP/443",
    muxXudpConcurrencyLabel: "XUDP concurrency",
    muxModeOff: "Off",
    muxModeXudp: "XUDP only",
    previewKicker: "Preview",
    previewTitle: "Generated routing.json",
    groupsKicker: "Groups",
    groupsTitle: "Traffic rules",
    importBtn: "Import",
    exportBtn: "Download",
    repairBtn: "Restart",
    saveApplyBtn: "Save and apply",
    logoutBtn: "Log out",
    addProfileBtn: "New",
    duplicateProfileBtn: "Duplicate",
    removeProfileBtn: "Delete",
    saveStateBtn: "Save",
    importProxyBtn: "Import vless://",
    probeProxyBtn: "Probe",
    addGroupBtn: "Add group",
    profileName: "Profile 1",
    defaultProfileName: "Profile",
    fallbackNote: "Fallback state when live state could not be loaded",
    copied: "Copied",
    imported: "Imported from xray routing",
    noGroups: "No groups yet. Click \"Add group\".",
    newGroup: "New group",
    active: "Active",
    remove: "Delete",
    comment: "Comment",
    commentPlaceholder: "For example: Copilot / Telegram / AI",
    domains: "Domains / GeoSite",
    cidr: "CIDR / GeoIP",
    geodataTitle: "GeoIP / GeoSite",
    geodataChecking: "Checking Geo databases...",
    geodataMissing: "Databases are not installed",
    geodataReadyFmt: "Installed: GeoIP {geoip}, GeoSite {geosite}; updated every 7 days",
    geodataHint: "geoip:google in CIDR, geosite:youtube in domains",
    geodataUpdate: "Update Geo databases",
    geodataUpdating: "Downloading and validating...",
    geodataUpdated: "Geo databases updated",
    geodataFailed: "Geo database update failed",
    currentState: "Current router state",
    groups: "Groups",
    activeGroups: "Active",
    vpnDomains: "VPN domains",
    bypassDomains: "Outside VPN",
    cidrShort: "CIDR",
    bypassGroupName: "Outside VPN",
    profileAdded: "New profile",
    profileCopySuffix: " copy",
    saveApplyDone: "Saved and applied",
    saveStateDone: "Profile saved",
    // Subscription form / list / actions
    subUrlEmpty: "URL is empty",
    subUrlNeedHttps: "URL must start with https://",
    subRefreshingFmt: "Refreshing \"{name}\"…",
    subEmpty: "subscription is empty",
    subCancelled: "refresh cancelled (subscription removed)",
    noSubscriptions: "No subscriptions",
    noManualKeys: "No manual keys",
    confirmDeleteKey: "Delete this key?",
    confirmDeleteSubFmt: "Delete subscription \"{name}\" and all its keys?",
    subRevealHint: "Reveal URL — button 👁",
    // UX helpers
    panelCollapseAria: "Collapse/expand",
    cidrPlaceholder: "geoip:google\n# 0.0.0.0/0 — entire IPv4",
    // Exit-IP
    exitDirect: "direct ({ip}) — add api.ipify.org to a VPN group",
    exitError: "error",
    exitVpnPrefix: "VPN:",
    // Persist
    persistQuotaError: "Could not save state in browser ({name}). Export state and clean old backups.",
    // Save & apply stepwise error
    saveApplyFailedStepFmt: "{msg} at step {step}: {err}",
    // Multi-key panel
    proxyPanelTitle: "Subscriptions & keys",
    subsHeading: "Subscriptions",
    manualKeysHeading: "Manual keys",
    activeKeyHeading: "Active key",
    addManualKeyBtn: "+ Manual key",
    addSubscriptionBtn: "+ Subscription",
    probeActiveBtn: "Probe active",
    manualKeyFormTitleNew: "New key",
    manualKeyFormTitleEdit: "Edit key",
    parseUriBtn: "Parse URI into fields",
    keyNameLabel: "Key name",
    keyNamePlaceholder: "My VPN",
    advancedFieldsSummary: "Advanced fields (auto-filled)",
    saveBtn: "Save",
    cancelBtn: "Cancel",
    newSubTitle: "New subscription",
    subNameLabel: "Name",
    subNamePlaceholder: "My subscription",
    subUrlLabel: "URL (https:// only)",
    saveSubscriptionBtn: "Fetch and save",
    manualKeySrc: "manual",
    keyEditBtn: "Edit",
    urlHideTitle: "Hide URL",
    urlShowTitle: "Show URL",
    urlCopyTitle: "Copy URL",
    subCopiedFmt: "URL \"{name}\" copied",
    subCopyManual: "Copy the URL manually:",
    subNoConfigs: "Subscription has no recognisable keys",
    subLoading: "Loading…",
    subLoadedFmt: "Loaded {n} key(s){errPart}",
    subLoadedErrPart: ", errors: {n}",
    subKeysNoneAddFirst: "Add at least one key first.",
    keysPluralForms: { one: "key", other: "keys" },
    subRefreshBtn: "↻ Refresh",
    subHwid: "Send router ID (X-HWID)",
    subHwidHint: "The provider may count the router as a separate device. Use the direct HTTPS subscription URL.",
    subHwidSave: "For scheduled refresh, click Save in Additional profile settings.",
    subHwidShow: "Show ID",
    subHwidHide: "Hide ID",
    subHwidError: "Could not read the router ID.",
    subAutoRefresh: "Auto-refresh, 6h",
    subAutoFailover: "Switch if server disappears / fails",
    subAutoRefreshEnabled: "Auto-refresh enabled. Click Save to persist the setting on the router.",
    subRefreshAddedFmt: "+{n} new",
    subRefreshKeptFmt: "~{n} unchanged",
    subRefreshRemovedFmt: "−{n} removed",
    subRefreshNoChanges: "no changes",
    manualKeyMissingFmt: "Missing: {fields}. Fill the fields or paste a vless:// / vmess:// / hysteria2:// / masque:// URI.",
    fieldAddress: "address",
    fieldUUID: "UUID",
    fieldPassword: "password",
    fieldPortRange: "port (1..65535)",
    stackSecondsFmt: "{n} sec",
    subActiveResetToFmt: " · active reset to \"{name}\"",
    subActiveResetPlain: " · active reset",
    fetchJustNow: "just now",
    fetchMinAgoFmt: "{n} min ago",
    fetchHourAgoFmt: "{n} h ago",
    fetchDayAgoFmt: "{n} d ago",
    fetchNever: "never fetched",
    loginRequiredFill: "Enter both login and password",
    repairDone: "Restart completed",
    importStateTitle: "Load a saved state file with profiles and groups.",
    exportStateTitle: "Download the current state file with profiles and groups.",
    saveStateTitle: "Save state on the router without applying xray changes.",
    saveApplyTitle: "Save state, generate 05_routing.json, back up files, and restart xray.",
    repairTitle: "Rebuild XKeen/xray runtime: xkeen chain and xray process.",
    importProxyTitle: "Import a VLESS, VMess, Hy2 or MASQUE URI",
    probeProxyTitle: "Test HTTPS via the applied XHTTP, MASQUE or Hy2 tunnel. Other keys use TCP.",
    authRequiredMessage: "Router session unavailable. Please sign in again.",
    authLoginHint: "Use your router username and password, or sign in to the router in another tab and return here.",
    authRouter: "Open router",
    authRejected: "The router declined sign-in. Check your username and password.",
    authUnavailable: "Could not check the session. Check the connection to the router and try again.",
    loginImported: "VLESS URL imported",
    importError: "Import error",
    partialSubscription: "Some links could not be parsed. The previous key list was kept.",
    invalidIdentity: "Invalid transport or duplicate rimeId. List unchanged.",
    staleActive: "Active key missing upstream. Last profile retained.",
    masqueDisabled: "MASQUE unavailable. Check the Xray core.",
    tunnelVerified: "Tunnel verified",
    probeAvailable: "TCP {address}:{port} is reachable{ipPart}",
    probeFailed: "Probe failed",
    probeError: "Probe error",
    invalidLogin: "Sign-in failed",
    logoutDone: "Session ended. Sign in again with your Keenetic credentials.",
    logoutTitle: "Ends the UI session and returns to the sign-in screen.",
    loginRequired: "Enter both username and password",
    invalidVlessUrl: "Expected a vless:// link",
    invalidRealitySecurity: "Expected security=reality",
    needOneProfile: "Need at least one profile",
    repairFailed: "Restart failed",
    saveStateFailed: "Save profile failed",
    saveApplyFailed: "Save/apply failed",
    stateFetchFailed: "state fetch failed",
    outboundsFetchFailed: "outbounds fetch failed",
    routerSessionRequired: "router ui authorization required",
    healthKicker: "Status",
    healthTitle: "Health and logs",
    healthRefreshBtn: "Refresh",
    healthRunning: "running",
    healthStopped: "stopped",
    healthCheckTproxy: "TPROXY rule at end of mangle PREROUTING",
    healthCheckIpRule: "ip rule with mask 0x111/0x111",
    healthCheckUdpIpset: "xkeen_udp_route ipset present",
    healthCheckBypassIpset: "xkeen_bypass ipset present",
    healthCheckPass: "ok",
    healthCheckFail: "fail",
    healthCheckNa: "not needed",
    healthFetchFailed: "Failed to load health status",
    restartXrayBtn: "↻ xray",
    restartSingboxBtn: "↻ sing-box",
    restartSelfhealBtn: "↻ self-heal",
    restartSvcDone: "Restart done",
    restartSvcFailed: "Restart failed",
    logsSelectLabel: "Log",
    logsLinesLabel: "Lines",
    loadLogsBtn: "Load",
    logsLoadFailed: "Failed to load log",
    logsEmpty: "(log file is empty)",
    logsCopyBtn: "Copy",
    logsCopiedDone: "Copied",
    dedupDomainsRemoved: "Removed redundant domains: {n} (covered by a parent domain)",
    dedupCidrsRemoved: "Removed redundant IP/CIDR: {n} (covered by a broader network)",
    importRoutesBtn: "Import JSON / list",
    importRoutesDone: "Imported: {domains} domains, {cidrs} IP/CIDR",
    importRoutesEmpty: "The file has no recognised domains or IPv4/CIDR entries",
    importRoutesFailed: "Failed to read route list: {error}",
    stackInfoFetchFailed: "Failed to load stack info",
    stackVersions: "Versions",
    stackXrayVer: "xray", stackSingboxVer: "sing-box", stackKernel: "kernel", stackUptime: "uptime",
    stackVpnSection: "VPN",
    stackVpnHost: "server", stackVpnExitIp: "exit IP", stackVpnSni: "TLS / Reality SNI",
    stackNetSection: "Network",
    stackWanIface: "WAN interface", stackWanIp: "WAN IP", stackGw: "default gateway", stackLan: "LAN net",
    stackXkeenSection: "xkeen",
    stackPolicy: "Keenetic policy", stackMark: "mark", stackTproxyPort: "TPROXY UDP", stackRedirectPort: "REDIRECT TCP", stackSsRelay: "SS-relay",
    stackRuntimeSection: "Runtime",
    stackSelfhealInterval: "self-heal interval", stackLogRotate: "log rotation", stackLogRotateValue: "once a day", stackBackupRetention: "backup retention", stackBackupRetentionValue: "last {n} files", stackFdThresh: "FD warn / critical",
    stackResourcesSection: "Resources",
    stackMem: "memory", stackDisk: "disk", stackConntrack: "conntrack", stackXrayFd: "xray FD",
    stackCopyHint: "Click to copy",
    toastSvcRestarting: "Restarting {svc}…",
    toastSvcRestarted: "{svc} restarted",
    toastSvcRestartFailed: "Failed to restart {svc}: {error}",
    toastRepairing: "Rebuilding runtime…",
    toastSavingState: "Saving profile…",
    toastSavingApplying: "Saving and applying…",
    toastProbing: "Probing {addr}:{port}…",
    toastInvalidDomains: "Removed non-domain/GeoSite entries: {list}",
    toastInvalidCidrs: "Removed non-IP/CIDR/GeoIP entries: {list}",
    ipsetUdpLabel: "UDP route ipset",
    ipsetBypassLabel: "Bypass ipset"
  }
};

let currentLang = localStorage.getItem(LANGUAGE_KEY) || "ru";
if (!LOCALES[currentLang]) currentLang = "ru";
let T = LOCALES[currentLang];
let AUTH_REQUIRED_MESSAGE = T.authRequiredMessage;
let AUTH_LOGIN_HINT = T.authLoginHint;

const debugState = { messages: [] };

const fallbackState = {
  activeProfileId: "profile-main",
  profiles: [
    {
      id: "profile-main",
      name: T.profileName,
      domainStrategy: "IPIfNonMatch",
      fallbackOutbound: "direct",
      proxyConfig: createDefaultProxyConfig(),
      muxConfig: createDefaultMuxConfig(),
      groups: [
        {
          id: "fallback-vpn",
          name: "VPN",
          note: T.fallbackNote,
          enabled: true,
          outboundTag: "vless-reality",
          domains: [],
          cidrs: []
        },
        {
          id: "fallback-bypass",
          name: T.bypassGroupName,
          note: "",
          enabled: true,
          outboundTag: "bypass",
          domains: [],
          cidrs: []
        }
      ]
    }
  ]
};

let state = null;
let masqueAvailable = false;

function canActivate(config) {
  return validTransport(config) && (config.protocol !== "masque" || masqueAvailable);
}

function firstAvailable(proxies) {
  return proxies.find(p => !p.stale && canActivate(p.config))?.id || null;
}


const els = {
  authRouterBtn: document.getElementById("authRouterBtn"),
  authOverlay: document.getElementById("authOverlay"),
  authTitle: document.getElementById("authTitle"),
  authLead: document.getElementById("authLead"),
  authLoginLabel: document.getElementById("authLoginLabel"),
  authPasswordLabel: document.getElementById("authPasswordLabel"),
  authLogin: document.getElementById("authLogin"),
  authPassword: document.getElementById("authPassword"),
  authStatus: document.getElementById("authStatus"),
  authSubmitBtn: document.getElementById("authSubmitBtn"),
  langLabel: document.getElementById("langLabel"),
  langSelect: document.getElementById("langSelect"),
  heroTitle: document.getElementById("heroTitle"),
  heroLead: document.getElementById("heroLead"),
  profileKicker: document.getElementById("profileKicker"),
  profileTitle: document.getElementById("profileTitle"),
  activeProfileLabel: document.getElementById("activeProfileLabel"),
  profileNameLabel: document.getElementById("profileNameLabel"),
  activeProfile: document.getElementById("activeProfile"),
  profileName: document.getElementById("profileName"),
  domainStrategyLabel: document.getElementById("domainStrategyLabel"),
  domainStrategy: document.getElementById("domainStrategy"),
  fallbackLabel: document.getElementById("fallbackLabel"),
  fallbackOutbound: document.getElementById("fallbackOutbound"),
  proxyTitle: document.getElementById("proxyTitle"),
  proxyUrlLabel: document.getElementById("proxyUrlLabel"),
  proxyAddressLabel: document.getElementById("proxyAddressLabel"),
  proxyPortLabel: document.getElementById("proxyPortLabel"),
  proxyAddress: document.getElementById("proxyAddress"),
  proxyPort: document.getElementById("proxyPort"),
  proxyUuid: document.getElementById("proxyUuid"),
  proxyFlow: document.getElementById("proxyFlow"),
  proxyPublicKey: document.getElementById("proxyPublicKey"),
  proxyServerName: document.getElementById("proxyServerName"),
  proxyShortId: document.getElementById("proxyShortId"),
  proxyFingerprint: document.getElementById("proxyFingerprint"),
  muxKicker: document.getElementById("muxKicker"),
  muxTitle: document.getElementById("muxTitle"),
  muxSummary: document.getElementById("muxSummary"),
  muxModeLabel: document.getElementById("muxModeLabel"),
  muxMode: document.getElementById("muxMode"),
  muxUdp443Label: document.getElementById("muxUdp443Label"),
  muxUdp443: document.getElementById("muxUdp443"),
  muxXudpConcurrencyLabel: document.getElementById("muxXudpConcurrencyLabel"),
  muxXudpConcurrency: document.getElementById("muxXudpConcurrency"),
  proxyImportUrl: document.getElementById("proxyImportUrl"),
  importProxyBtn: document.getElementById("importProxyBtn"),
  probeProxyBtn: document.getElementById("probeProxyBtn"),
  proxyProbeStatus: document.getElementById("proxyProbeStatus"),
  addManualKeyBtn: document.getElementById("addManualKeyBtn"),
  addSubscriptionBtn: document.getElementById("addSubscriptionBtn"),
  subscriptionsList: document.getElementById("subscriptionsList"),
  manualKeysList: document.getElementById("manualKeysList"),
  activeProxyList: document.getElementById("activeProxyList"),
  manualKeyForm: document.getElementById("manualKeyForm"),
  manualKeyFormTitle: document.getElementById("manualKeyFormTitle"),
  manualKeyName: document.getElementById("manualKeyName"),
  saveManualKeyBtn: document.getElementById("saveManualKeyBtn"),
  cancelManualKeyBtn: document.getElementById("cancelManualKeyBtn"),
  subscriptionForm: document.getElementById("subscriptionForm"),
  newSubscriptionName: document.getElementById("newSubscriptionName"),
  newSubscriptionUrl: document.getElementById("newSubscriptionUrl"),
  newSubscriptionHwid: document.getElementById("newSubscriptionHwid"),
  subscriptionFormStatus: document.getElementById("subscriptionFormStatus"),
  saveSubscriptionBtn: document.getElementById("saveSubscriptionBtn"),
  cancelSubscriptionBtn: document.getElementById("cancelSubscriptionBtn"),
  subsHeading: document.getElementById("subsHeading"),
  manualKeysHeading: document.getElementById("manualKeysHeading"),
  activeKeyHeading: document.getElementById("activeKeyHeading"),
  keyNameLabelSpan: document.getElementById("keyNameLabelSpan"),
  advancedFieldsSummary: document.getElementById("advancedFieldsSummary"),
  newSubTitle: document.getElementById("newSubTitle"),
  subNameLabelSpan: document.getElementById("subNameLabelSpan"),
  subUrlLabelSpan: document.getElementById("subUrlLabelSpan"),
  addManualKeyBtn: document.getElementById("addManualKeyBtn"),
  addSubscriptionBtn: document.getElementById("addSubscriptionBtn"),
  previewKicker: document.getElementById("previewKicker"),
  previewTitle: document.getElementById("previewTitle"),
  groups: document.getElementById("groups"),
  stats: document.getElementById("stats"),
  preview: document.getElementById("routingPreview"),
  groupsKicker: document.getElementById("groupsKicker"),
  groupsTitle: document.getElementById("groupsTitle"),
  addGroupBtn: document.getElementById("addGroupBtn"),
  geodataTitle: document.getElementById("geodataTitle"),
  geodataStatus: document.getElementById("geodataStatus"),
  geodataHint: document.getElementById("geodataHint"),
  updateGeodataBtn: document.getElementById("updateGeodataBtn"),
  addProfileBtn: document.getElementById("addProfileBtn"),
  duplicateProfileBtn: document.getElementById("duplicateProfileBtn"),
  removeProfileBtn: document.getElementById("removeProfileBtn"),
  exportStateBtn: document.getElementById("exportStateBtn"),
  repairRuntimeBtn: document.getElementById("repairRuntimeBtn"),
  logoutBtn: document.getElementById("logoutBtn"),
  importStateBtn: document.getElementById("importStateBtn"),
  importStateInput: document.getElementById("importStateInput"),
  saveStateBtn: document.getElementById("saveStateBtn"),
  saveApplyBtn: document.getElementById("saveApplyBtn"),
  healthKicker: document.getElementById("healthKicker"),
  healthTitle: document.getElementById("healthTitle"),
  refreshHealthBtn: document.getElementById("refreshHealthBtn"),
  healthBadges: document.getElementById("healthBadges"),
  exitIpRow: document.getElementById("exitIpRow"),
  healthChecks: document.getElementById("healthChecks"),
  stackInfo: document.getElementById("stackInfo"),
  restartXrayBtn: document.getElementById("restartXrayBtn"),
  restartSingboxBtn: document.getElementById("restartSingboxBtn"),
  restartSelfhealBtn: document.getElementById("restartSelfhealBtn"),
  logsSelectLabel: document.getElementById("logsSelectLabel"),
  logsSelect: document.getElementById("logsSelect"),
  logsLinesLabel: document.getElementById("logsLinesLabel"),
  logsLinesSelect: document.getElementById("logsLinesSelect"),
  loadLogsBtn: document.getElementById("loadLogsBtn"),
  logsPreview: document.getElementById("logsPreview"),
  logsPreviewWrap: document.getElementById("logsPreviewWrap"),
  logsCopyBtn: document.getElementById("logsCopyBtn")
};

window.addEventListener("error", (event) => {
  pushDebug(`window.error: ${event.message}`);
});

window.addEventListener("unhandledrejection", (event) => {
  pushDebug(`unhandledrejection: ${String(event.reason)}`);
});

if (!globalThis.__ANTIGOBLIN_HEADLESS__) {
  bindTopLevel();
  setupPanelCollapse();
  bootstrap();
}

function setupPanelCollapse() {
  const panels = document.querySelectorAll(".panel");
  panels.forEach((panel, idx) => {
    const header = panel.querySelector(".panel-header");
    if (!header) return;
    if (header.querySelector(".panel-collapse-toggle")) return;
    const id = panel.dataset.panelId || `panel-${idx}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "panel-collapse-toggle";
    btn.setAttribute("aria-expanded", "true");
    header.insertBefore(btn, header.firstChild);
    const saved = localStorage.getItem(`panel-collapsed-${id}`) ??
      (id === "health" || id === "preview" ? "1" : "0");
    btn.setAttribute("aria-label", T.panelCollapseAria);
    const apply = (collapsed) => {
      panel.classList.toggle("collapsed", collapsed);
      btn.setAttribute("aria-expanded", String(!collapsed));
    };
    apply(saved === "1");
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      const next = !panel.classList.contains("collapsed");
      apply(next);
      localStorage.setItem(`panel-collapsed-${id}`, next ? "1" : "0");
    });
  });
}

async function bootstrap(verifiedState) {
  try {
    state = verifiedState ?? await loadRemoteState();
    await hydrateProxyConfigFromRemote();
    appliedStateSnapshot = JSON.stringify(state);
    pushDebug(`loaded live state: profiles=${state.profiles.length}, activeGroups=${getActiveProfile()?.groups?.length ?? 0}`);
    hideAuthOverlay();
    persistAndRender();
    renderHealth().catch(() => {});
    renderStackInfo().catch(() => {});
    renderGeodataStatus().catch(() => {});
    startExitIpCheck();
    loadDevicePolicy();
    appUpdateRequest("status").then(showAppUpdateState).catch(() => {});
  } catch (error) {
    pushDebug(`bootstrap failed: ${error.message}`);
    if (isAuthError(error)) {
      state = cloneFallback();
      render();
      showAuthOverlay(T.authLoginHint);
      return;
    }
    const saved = loadState();
    if (saved) {
      const savedProfile = (saved.profiles || []).find((profile) => profile.id === saved.activeProfileId) || saved.profiles?.[0];
      pushDebug(`loaded from localStorage after live failure: profiles=${saved.profiles?.length ?? 0}, activeGroups=${savedProfile?.groups?.length ?? 0}`);
      state = saved;
      render();
      return;
    }

    state = cloneFallback();
    persistAndRender();
  }
}

function routerPanelUrl(location) {
  // Keep the same browser cookie host. Never forward query parameters or credentials.
  if (!["http:", "https:"].includes(location.protocol)) return null;
  return location.protocol + "//" + location.hostname + "/";
}

async function checkRouterSession() {
  if (els.authOverlay.hidden || document.hidden || els.authSubmitBtn.disabled || els.authPassword.value || els.authLead.textContent === T.logoutDone) return;
  els.authSubmitBtn.disabled = true;
  setAuthStatus("info", "");
  try {
    // Only the existing authenticated state endpoint can grant access.
    const live = await loadRemoteState();
    if (!els.authOverlay.hidden) await bootstrap(live);
  } catch (error) {
    if (!isAuthError(error)) setAuthStatus("error", T.authUnavailable);
  } finally {
    els.authSubmitBtn.disabled = false;
  }
}

function bindRouterSession() {
  const url = routerPanelUrl(window.location);
  els.authRouterBtn.hidden = !url;
  els.authRouterBtn.addEventListener("click", () => {
    els.authPassword.value = "";
    els.authLead.textContent = T.authLoginHint;
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  });
  // No background polling or password resubmission. Recheck on tab return.
  document.addEventListener("visibilitychange", checkRouterSession);
}

function bindTopLevel() {
  bindRouterSession();
  document.getElementById("defaultVpnPolicy")?.addEventListener("change", changeDevicePolicy);
  document.getElementById("updateAppBtn")?.addEventListener("click", updateApplication);
  if (els.langSelect) {
    els.langSelect.value = currentLang;
    els.langSelect.addEventListener("change", () => {
      currentLang = LOCALES[els.langSelect.value] ? els.langSelect.value : "ru";
      localStorage.setItem(LANGUAGE_KEY, currentLang);
      T = LOCALES[currentLang];
      AUTH_REQUIRED_MESSAGE = T.authRequiredMessage;
      AUTH_LOGIN_HINT = T.authLoginHint;
      render();
      // render() re-renders profile/proxies/groups/preview but not the
      // health and stack-info panels — those pull from the router and
      // are refreshed on their own cadence. Kick a redraw so the running
      // /stopped badges, section titles and value labels flip languages
      // instead of showing yesterday's locale until the next probe.
      renderHealth().catch(() => {});
      renderStackInfo().catch(() => {});
      renderGeodataStatus().catch(() => {});
    });
  }

  els.authSubmitBtn.addEventListener("click", async () => {
    if (els.authSubmitBtn.disabled) return;
    const previous = els.authSubmitBtn.textContent;
    els.authSubmitBtn.disabled = true;
    els.authSubmitBtn.textContent = T.authSubmitting;
    setAuthStatus("info", "");
    try {
      await loginToRouter(els.authLogin.value, els.authPassword.value);
      els.authPassword.value = "";
      await bootstrap();
    } catch (error) {
      // Only the status-badge — showAuthOverlay would overwrite the
      // authLead hint with the same error, showing the text twice.
      els.authPassword.value = "";
      setAuthStatus("error", error.message || T.invalidLogin);
    } finally {
      els.authSubmitBtn.disabled = false;
      els.authSubmitBtn.textContent = previous;
    }
  });

  els.authPassword.addEventListener("keydown", async (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      els.authSubmitBtn.click();
    }
  });

  els.authLogin.addEventListener("keydown", async (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      els.authSubmitBtn.click();
    }
  });

  els.importStateBtn.title = T.importStateTitle;
  els.exportStateBtn.title = T.exportStateTitle;
  els.saveStateBtn.title = T.saveStateTitle;
  els.saveApplyBtn.title = T.saveApplyTitle;
  els.repairRuntimeBtn.title = T.repairTitle;
  els.importProxyBtn.title = T.importProxyTitle;
  els.probeProxyBtn.title = T.probeProxyTitle;
  els.logoutBtn.title = T.logoutTitle;

  if (els.updateGeodataBtn) {
    els.updateGeodataBtn.addEventListener("click", updateGeodata);
  }

  els.logoutBtn.addEventListener("click", async () => {
    try {
      await logoutFromRouter();
    } catch (error) {
      pushDebug(`logout failed: ${error.message}`);
    }
    // Stop background polling — after logout every CGI call will 401,
    // and the visibilitychange listener would keep re-triggering it.
    if (exitIpTimer) { clearInterval(exitIpTimer); exitIpTimer = null; }
    lastKnownVpnIp = null;
    EXIT_IP_LOG.length = 0;
    if (els.exitIpRow) els.exitIpRow.innerHTML = "";
    state = cloneFallback();
    render();
    showAuthOverlay(T.logoutDone);
  });

  els.activeProfile.addEventListener("change", () => {
    state.activeProfileId = els.activeProfile.value;
    persistAndRender();
  });

  els.profileName.addEventListener("input", () => {
    const profile = getActiveProfile();
    if (!profile) return;
    profile.name = els.profileName.value;
    persistState();
    renderProfiles();
    els.activeProfile.value = state.activeProfileId || "";
  });

  els.domainStrategy.addEventListener("change", () => {
    const profile = getActiveProfile();
    if (!profile) return;
    profile.domainStrategy = els.domainStrategy.value;
    persistState();
    renderPreview();
  });

  els.fallbackOutbound.addEventListener("change", () => {
    const profile = getActiveProfile();
    if (!profile) return;
    profile.fallbackOutbound = els.fallbackOutbound.value;
    persistState();
    renderPreview();
  });

  bindProxyField(els.proxyAddress, "address");
  bindProxyField(els.proxyPort, "port", (value) => sanitizeProxyPort(value));
  bindProxyField(els.proxyUuid, "uuid");
  bindProxyField(els.proxyFlow, "flow");
  bindProxyField(els.proxyPublicKey, "publicKey");
  bindProxyField(els.proxyServerName, "serverName");
  bindProxyField(els.proxyShortId, "shortId");
  bindProxyField(els.proxyFingerprint, "fingerprint");
  bindMuxField(els.muxMode, "mode");
  bindMuxField(els.muxUdp443, "xudpProxyUDP443");
  // Concurrency: validate on `change` (blur / commit), not on every keystroke.
  // Otherwise clampInt turns "70000" into "1024" mid-typing and the cursor
  // jumps to the end. Same reason we can't clear the field to retype it.
  bindMuxField(els.muxXudpConcurrency, "xudpConcurrency", (value) => clampInt(value, 8, 1, 1024), "change");

  els.importProxyBtn.addEventListener("click", () => {
    const raw = (els.proxyImportUrl.value || "").trim();
    const profile = getActiveProfile();
    if (!profile) return;

    // Multi-protocol: vmess and hysteria2 don't fit the legacy "fill form
    // fields" flow (their schemas differ), so we add them directly as a
    // proxy entry and close the form.
    let parsed = null;
    if (/^masque:\/\//i.test(raw)) parsed = parseMasqueUri(raw);
    else if (/^(hysteria2|hy2):\/\//i.test(raw)) parsed = parseHysteria2Uri(raw);
    else if (/^vmess:\/\//i.test(raw)) parsed = parseVmessUri(raw);

    if (parsed) {
      if (!parsed.ok) {
        setProbeStatus("error", `${T.importError || "Import error"}: ${parsed.error}`);
        return;
      }
      const name = (els.manualKeyName?.value || "").trim() || parsed.config.name || parsed.config.address;
      profile.proxies = profile.proxies || [];
      if (editingProxyId) {
        // Edit-mode: patch the existing key instead of pushing a duplicate.
        // Symmetric with the vless flow below (which fills form fields
        // that saveManualKey then commits to the existing entry).
        const existing = profile.proxies.find((p) => p.id === editingProxyId);
        if (existing) {
          existing.name = name;
          existing.config = parsed.config;
        }
      } else {
        const newProxy = {
          id: `proxy-${newId()}`,
          name,
          source: "manual",
          config: parsed.config
        };
        profile.proxies.push(newProxy);
        if (!profile.activeProxyId && canActivate(parsed.config)) profile.activeProxyId = newProxy.id;
      }
      // Import committed the buffer — don't let closeManualKeyForm revert.
      manualKeyFormSnapshot = null;
      closeManualKeyForm();
      persistState();
      renderProxiesPanel(profile);
      return;
    }

    // Vless URL that didn't hit the multi-key path above: use the same
    // wider parser (parseVlessUri) so vless-tls / vless-none also work
    // from the manual form, not only through subscription.
    const vlessParsed = parseVlessUri(raw);
    if (!vlessParsed.ok) {
      setProbeStatus("error", `${T.importError || "Ошибка импорта"}: ${vlessParsed.error}`);
      return;
    }
    profile.proxyConfig = {
      ...createDefaultProxyConfig(),
      ...vlessParsed.config
    };
    persistState();
    renderProxyConfig(profile);
    setProbeStatus("success", T.loginImported);
  });

  els.probeProxyBtn.addEventListener("click", async () => {
    const profile = getActiveProfile();
    if (!profile) return;
    const config = getActiveProxyConfig(profile);
    els.probeProxyBtn.disabled = true;
    const toast = showToast(formatMessage(T.toastProbing || "Проверка {addr}:{port}...", { addr: config.address, port: config.port }), { kind: "progress" });
    try {
      const probe = await probeProxy(config);
      if (probe.ok) {
        const ipPart = probe.resolvedIp ? `, IP ${probe.resolvedIp}` : "";
        toast.update(probe.tunnel ? T.tunnelVerified + " · " + securityBadge(config) : formatMessage(T.probeAvailable, { address: probe.address, port: probe.port, ipPart }), "success");
      } else {
        toast.update(probe.error || T.probeFailed, "error");
      }
    } catch (error) {
      toast.update(`${T.probeError}: ${error.message}`, "error");
    } finally {
      els.probeProxyBtn.disabled = false;
    }
  });

  // --- Multi-key UI wiring ---

  if (els.addManualKeyBtn) {
    els.addManualKeyBtn.addEventListener("click", () => openManualKeyForm(null));
  }
  if (els.addSubscriptionBtn) {
    els.addSubscriptionBtn.addEventListener("click", () => openSubscriptionForm());
  }
  if (els.cancelManualKeyBtn) {
    els.cancelManualKeyBtn.addEventListener("click", () => closeManualKeyForm());
  }
  if (els.saveManualKeyBtn) {
    els.saveManualKeyBtn.addEventListener("click", () => saveManualKey());
  }
  if (els.cancelSubscriptionBtn) {
    els.cancelSubscriptionBtn.addEventListener("click", () => closeSubscriptionForm());
  }
  if (els.saveSubscriptionBtn) {
    els.saveSubscriptionBtn.addEventListener("click", () => saveSubscription());
  }

  els.newSubscriptionHwid?.addEventListener("click", handleHwidClick);
  els.newSubscriptionHwid?.addEventListener("change", (event) => {
    if (!event.target.checked) {
      els.newSubscriptionHwid.innerHTML = subscriptionHwidControl("", false);
    }
  });
  if (els.subscriptionsList) {
    els.subscriptionsList.addEventListener("click", handleHwidClick);
    els.subscriptionsList.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-act]");
      if (!btn) return;
      const id = btn.dataset.id;
      switch (btn.dataset.act) {
        case "refresh-sub": refreshSubscription(id); break;
        case "delete-sub":  deleteSubscription(id); break;
        case "reveal-sub":  toggleRevealSub(id); break;
        case "copy-sub":    copySubUrl(id); break;
      }
    });
    els.subscriptionsList.addEventListener("change", (event) => {
      const hwid = event.target.closest('input[data-act="toggle-hwid"]');
      if (hwid) {
        const profile = getActiveProfile();
        const sub = profile?.subscriptions?.find(item => item.id === hwid.dataset.id);
        if (!sub || refreshingSubs.has(sub.id)) return;
        sub.sendHwid = hwid.checked;
        persistState();
        renderSubscriptionsList(profile);
        showToast(T.subHwidSave, { kind: "info", ttl: 5000 });
        return;
      }
      const refreshToggle = event.target.closest('input[data-act="toggle-auto-refresh"]');
      if (refreshToggle) {
        toggleSubscriptionAutoRefresh(refreshToggle.dataset.id, refreshToggle.checked);
        return;
      }
      const failoverToggle = event.target.closest('input[data-act="toggle-auto-failover"]');
      if (failoverToggle) toggleSubscriptionAutoFailover(failoverToggle.dataset.id, failoverToggle.checked);
    });
  }

  if (els.manualKeysList) {
    els.manualKeysList.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-act]");
      if (!btn) return;
      const id = btn.dataset.id;
      if (btn.dataset.act === "edit-proxy") openManualKeyForm(id);
      else if (btn.dataset.act === "delete-proxy") deleteProxy(id);
    });
  }

  if (els.activeProxyList) {
    els.activeProxyList.addEventListener("click", (event) => {
      const row = event.target.closest(".active-row");
      if (!row) return;
      const proxyId = row.dataset.proxyId;
      if (proxyId) setActiveProxy(proxyId);
    });
    // Keyboard nav on the radios (Tab + arrow keys) fires `change` but
    // not `click`, so without this handler a keyboard-only user could
    // never switch the active key — the next re-render would reset the
    // visual selection back to the persisted activeProxyId.
    els.activeProxyList.addEventListener("change", (event) => {
      const target = event.target;
      if (target && target.matches && target.matches('input[type="radio"][name="activeProxy"]')) {
        setActiveProxy(target.value);
      }
    });
  }

  els.addGroupBtn.addEventListener("click", () => {
    const profile = getActiveProfile();
    if (!profile) return;
    profile.groups.unshift(createEmptyGroup());
    persistAndRender();
  });
  if (typeof AntiGoblinServices !== "undefined") {
    const button = document.createElement("button");
    button.id = "addServicesBtn";
    button.type = "button";
    button.textContent = AntiGoblinServices.labels[currentLang].add;
    button.addEventListener("click", () => openServicePicker());
    els.addGroupBtn.before(button);
  }

  els.addProfileBtn.addEventListener("click", () => {
    const profile = createEmptyProfile(T.profileAdded);
    state.profiles.push(profile);
    state.activeProfileId = profile.id;
    persistAndRender();
  });

  els.duplicateProfileBtn.addEventListener("click", () => {
    const profile = getActiveProfile();
    if (!profile) return;
    const copy = cloneProfile(profile);
    copy.id = newId();
    copy.name = `${profile.name || T.defaultProfileName}${T.profileCopySuffix}`;
    copy.groups = copy.groups.map((group) => ({ ...group, id: newId() }));
    state.profiles.push(copy);
    state.activeProfileId = copy.id;
    persistAndRender();
  });

  els.removeProfileBtn.addEventListener("click", () => {
    if ((state.profiles || []).length <= 1) {
      alert(T.needOneProfile);
      return;
    }
    state.profiles = state.profiles.filter((profile) => profile.id !== state.activeProfileId);
    state.activeProfileId = state.profiles[0].id;
    persistAndRender();
  });

  els.exportStateBtn.addEventListener("click", () => {
    const profile = getActiveProfile();
    downloadJson(`${slugify(profile?.name || "xkeen")}-state.json`, state);
  });

  if (els.refreshHealthBtn) {
    els.refreshHealthBtn.addEventListener("click", async () => {
      els.refreshHealthBtn.disabled = true;
      try {
        await Promise.all([
          renderHealth().catch(() => {}),
          renderStackInfo().catch(() => {})
        ]);
      } finally {
        els.refreshHealthBtn.disabled = false;
      }
    });
  }
  for (const [btn, svc, label] of [
    [els.restartXrayBtn, "xray", "xray"],
    [els.restartSingboxBtn, "singbox", "sing-box"],
    [els.restartSelfhealBtn, "selfheal", "self-heal"]
  ]) {
    if (!btn) continue;
    btn.title = formatMessage(T.toastSvcRestarting || "Restart {svc}", { svc: label });
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      const toast = showToast(formatMessage(T.toastSvcRestarting || "Перезапуск {svc}...", { svc: label }), { kind: "progress" });
      try {
        await restartService(svc);
        toast.update(formatMessage(T.toastSvcRestarted || "{svc} перезапущен", { svc: label }), "success");
        // Same anti-pattern as saveApply had: awaiting health+stack refresh
        // in the try keeps the button greyed-out for up to ~40s after the
        // success toast if either CGI stalls to its timeout. Re-enable now
        // and refresh the panels fire-and-forget.
        btn.disabled = false;
        renderHealth().catch(() => {});
        renderStackInfo().catch(() => {});
        return;
      } catch (error) {
        toast.update(formatMessage(T.toastSvcRestartFailed || "Ошибка перезапуска {svc}: {error}", { svc: label, error: error.message }), "error");
      } finally {
        btn.disabled = false;
      }
    });
  }
  if (els.logsCopyBtn) {
    els.logsCopyBtn.addEventListener("click", async () => {
      const text = els.logsPreview ? (els.logsPreview.textContent || "") : "";
      if (!text.trim()) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.position = "absolute";
          ta.style.left = "-9999px";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
        }
        const previous = els.logsCopyBtn.textContent;
        els.logsCopyBtn.classList.add("copied");
        els.logsCopyBtn.textContent = T.logsCopiedDone || "Скопировано";
        setTimeout(() => {
          els.logsCopyBtn.classList.remove("copied");
          els.logsCopyBtn.textContent = previous;
        }, 1500);
      } catch (_e) {
        /* noop */
      }
    });
  }
  if (els.loadLogsBtn) {
    els.loadLogsBtn.addEventListener("click", async () => {
      const svc = els.logsSelect ? els.logsSelect.value : "selfheal";
      const lines = els.logsLinesSelect ? els.logsLinesSelect.value : "100";
      els.loadLogsBtn.disabled = true;
      const previous = els.loadLogsBtn.textContent;
      els.loadLogsBtn.textContent = `${previous}...`;
      try {
        const text = await fetchLogs(svc, lines);
        els.logsPreview.textContent = text && text.trim() ? text : T.logsEmpty;
        if (els.logsPreviewWrap) els.logsPreviewWrap.hidden = false;
      } catch (error) {
        els.logsPreview.textContent = `${T.logsLoadFailed}: ${error.message}`;
        if (els.logsPreviewWrap) els.logsPreviewWrap.hidden = false;
      } finally {
        els.loadLogsBtn.textContent = previous;
        els.loadLogsBtn.disabled = false;
      }
    });
  }

  els.repairRuntimeBtn.addEventListener("click", async () => {
    els.repairRuntimeBtn.disabled = true;
    const toast = showToast(T.toastRepairing || "Перестройка runtime...", { kind: "progress" });
    try {
      await repairRemoteRuntime();
      toast.update(T.repairDone, "success");
      els.repairRuntimeBtn.disabled = false;
      renderHealth().catch(() => {});
      renderStackInfo().catch(() => {});
      loadDevicePolicy();
      return;
    } catch (error) {
      if (isAuthError(error)) showAuthOverlay(AUTH_LOGIN_HINT);
      toast.update(`${T.repairFailed}: ${error.message}`, "error");
    } finally {
      els.repairRuntimeBtn.disabled = false;
    }
  });

  els.importStateBtn.addEventListener("click", () => els.importStateInput.click());

  els.importStateInput.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    state = normalizeState(JSON.parse(text));
    // Imported files cannot opt a router into sharing its identity.
    for (const profile of state.profiles) {
      for (const sub of profile.subscriptions || []) sub.sendHwid = false;
    }
    pushDebug(`imported state: profiles=${state.profiles.length}, activeGroups=${getActiveProfile()?.groups?.length ?? 0}`);
    persistAndRender();
    event.target.value = "";
  });

  els.saveStateBtn.addEventListener("click", async () => {
    els.saveStateBtn.disabled = true;
    const toast = showToast(T.toastSavingState || "Сохранение профиля...", { kind: "progress" });
    try {
      await saveRemoteState();
      persistState();
      toast.update(T.saveStateDone, "success");
    } catch (error) {
      if (isAuthError(error)) showAuthOverlay(AUTH_LOGIN_HINT);
      toast.update(`${T.saveStateFailed}: ${error.message}`, "error");
    } finally {
      els.saveStateBtn.disabled = false;
    }
  });

  els.saveApplyBtn.addEventListener("click", async () => {
    els.saveApplyBtn.disabled = true;
    const appliedSnapshot = JSON.stringify(state);
    const layout = document.querySelector(".layout");
    if (layout) layout.inert = true;
    const toast = showToast(T.toastSavingApplying || "Сохранение и применение...", { kind: "progress" });
    // Save is a 4-step pipeline. Each step can partially succeed on the
    // router; if step 3 fails, step 1+2 already committed. Tag the current
    // step so the user sees WHICH one failed, not a generic "Save failed".
    let step = "state";
    try {
      const selected = getActiveProxyConfig(getActiveProfile());
      if (!canActivate(selected)) throw new Error(T.masqueDisabled);
      const docs = await prepareProxyDocuments(getActiveProfile());
      step = currentApplyStep = "state"; renderApplyStatus(); await saveRemoteState();
      step = currentApplyStep = "outbounds"; renderApplyStatus(); await saveRemoteOutbounds(docs.outbounds);
      step = currentApplyStep = "sing-box"; renderApplyStatus(); await saveRemoteSingbox(docs.singbox);
      step = "routing";
      currentApplyStep = step; renderApplyStatus();
      // Routing apply is the heaviest CGI call in the pipeline: validate the
      // whole confdir with `xray -test`, then a graceful xray restart (up to
      // ~8s waiting for the old PID + ~12s polling :61219 to come back up).
      // Under a busy apply lock or slow flash it can push past the 20s
      // default. 45s comfortably covers a real restart while still cutting
      // in well before uhttpd's own `-t 120` timeout.
      const routingResponse = await fetchWithTimeout(LIVE_ROUTING_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(buildRoutingDocument(getActiveProfile()))
      }, 45000);
      await parseResponseOrThrow(routingResponse);
      step = "done";
      appliedStateSnapshot = appliedSnapshot;
      persistState();
      // Active key / VPN host might have changed by this apply; drop
      // cached exit-IP so the next tick can re-detect.
      lastKnownVpnIp = null;
      EXIT_IP_LOG.length = 0;
      toast.update(T.saveApplyDone, "success");
      // Re-enable Save & Apply BEFORE health/stack refreshes — otherwise
      // if both /health and /stack-info stall on their 20s timeouts the
      // user sits with a greyed-out button for ~40s after the toast
      // already said success, and thinks the apply is still in flight.
      els.saveApplyBtn.disabled = false;
      renderHealth().catch(() => {});
      renderStackInfo().catch(() => {});
      return;
    } catch (error) {
      if (isAuthError(error)) showAuthOverlay(AUTH_LOGIN_HINT);
      const stepLabel = step === "state" ? "state" :
                        step === "outbounds" ? "outbounds" :
                        step === "sing-box" ? "sing-box" :
                        "routing";
      toast.update(formatMessage(T.saveApplyFailedStepFmt, { msg: T.saveApplyFailed, step: stepLabel, err: error.message }), "error");
      pushDebug(`saveApply failed at step=${step}: ${error.message}`);
    } finally {
      currentApplyStep = "";
      if (layout) layout.inert = appUpdateActive;
      renderApplyStatus();
      els.saveApplyBtn.disabled = false;
    }
  });
}

async function saveRemoteState() {
  const stateResponse = await fetchWithTimeout(STATE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify(state)
  });
  await parseResponseOrThrow(stateResponse);
}

async function saveRemoteOutbounds(outbounds) {
  const outboundsResponse = await fetchWithTimeout(OUTBOUNDS_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify(outbounds)
  });
  await parseResponseOrThrow(outboundsResponse);
}

async function saveRemoteSingbox(singbox) {
  const response = await fetchWithTimeout(SINGBOX_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify(singbox)
  }, SINGBOX_APPLY_TIMEOUT_MS);
  await parseResponseOrThrow(response);
}

async function repairRemoteRuntime() {
  const response = await fetchWithTimeout(REPAIR_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    },
    body: "{}"
  });
  await parseResponseOrThrow(response);
}

function formatFileSize(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

async function renderGeodataStatus() {
  if (!els.geodataStatus) return;
  els.geodataStatus.className = "geodata-status";
  els.geodataStatus.textContent = T.geodataChecking;
  try {
    const response = await fetchWithTimeout(GEODATA_STATUS_URL, { cache: "no-store" }, 15000);
    const payload = await parseResponseOrThrow(response);
    if (!payload.installed) {
      els.geodataStatus.className = "geodata-status error";
      els.geodataStatus.textContent = T.geodataMissing;
      return;
    }
    els.geodataStatus.className = "geodata-status ok";
    els.geodataStatus.textContent = formatMessage(T.geodataReadyFmt, {
      geoip: formatFileSize(payload.geoipSize),
      geosite: formatFileSize(payload.geositeSize)
    });
  } catch (error) {
    if (isAuthError(error)) return;
    els.geodataStatus.className = "geodata-status error";
    els.geodataStatus.textContent = `${T.geodataFailed}: ${String(error.message || error).slice(0, 120)}`;
  }
}

async function updateGeodata() {
  if (!els.updateGeodataBtn) return;
  const previous = els.updateGeodataBtn.textContent;
  els.updateGeodataBtn.disabled = true;
  els.updateGeodataBtn.textContent = T.geodataUpdating;
  if (els.geodataStatus) {
    els.geodataStatus.className = "geodata-status";
    els.geodataStatus.textContent = T.geodataUpdating;
  }
  const toast = showToast(T.geodataUpdating, { kind: "progress" });
  try {
    const response = await fetchWithTimeout(GEODATA_UPDATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: "{}"
    }, 120000);
    await parseResponseOrThrow(response);
    toast.update(T.geodataUpdated, "success");
    await renderGeodataStatus();
  } catch (error) {
    if (isAuthError(error)) showAuthOverlay(AUTH_LOGIN_HINT);
    toast.update(`${T.geodataFailed}: ${error.message}`, "error");
    await renderGeodataStatus().catch(() => {});
  } finally {
    els.updateGeodataBtn.disabled = false;
    els.updateGeodataBtn.textContent = previous;
  }
}

function healthSeverity(status) {
  if (!status || status === "ok") return "ok";
  if (status.endsWith("_critical") || status === "xray_down") return "critical";
  if (status.endsWith("_warn")) return "warn";
  return "ok";
}

function fdSeverity(fd, limit) {
  if (!Number.isFinite(fd) || !Number.isFinite(limit) || fd < 0 || limit <= 0) return "ok";
  const pct = fd / limit * 100;
  if (pct >= 95) return "critical";
  if (pct >= 80) return "warn";
  return "ok";
}

function ctSeverity(count, max) {
  if (!max) return "ok";
  const pct = (count / max) * 100;
  if (pct >= 95) return "critical";
  if (pct >= 85) return "warn";
  return "ok";
}

function vpnSeverity(vpn, services) {
  const transport = String(vpn?.transport || "tcp").toLowerCase();
  if (transport === "udp" && vpn.protocol && vpn.protocol !== "hysteria2") {
    if (!services?.xray?.running || !services.xray.listenTcp) return "critical";
    return vpn.host ? "ok" : "warn";
  }
  if (transport === "udp") {
    if (!services?.singbox?.running || !services?.singbox?.listenUdp) return "critical";
    return vpn?.host ? "ok" : "warn";
  }
  if ((vpn?.orphanFin || 0) >= 30 || (vpn?.finWait || 0) >= 50) return "critical";
  if ((vpn?.orphanFin || 0) >= 20 || (vpn?.finWait || 0) >= 20) return "warn";
  if ((vpn?.established || 0) === 0) return "warn";
  return "ok";
}

function severityClass(sev) {
  if (sev === "critical") return "health-bad";
  if (sev === "warn") return "health-warn";
  return "health-ok";
}

async function renderHealth() {
  if (!els.healthBadges || !els.healthChecks) return;
  els.healthBadges.innerHTML = '<div class="health-loading">…</div>';
  els.healthChecks.innerHTML = "";
  let payload;
  try {
    payload = await fetchHealth();
  } catch (error) {
    els.healthBadges.innerHTML = `<div class="health-error">${escapeHtml(T.healthFetchFailed)}: ${escapeHtml(error.message)}</div>`;
    return;
  }
  const available = payload.services?.xray?.masque === true;
  if (masqueAvailable !== available) {
    masqueAvailable = available;
    const active = getActiveProfile();
    if (active) {
      if (!active.activeProxyId) active.activeProxyId = firstAvailable(active.proxies || []);
      renderProxiesPanel(active);
    }
  }
  const services = payload.services || {};
  const checks = payload.checks || {};
  const sizes = payload.ipsetSize || {};
  const fd = payload.xrayFd || {};
  const ct = payload.conntrack || {};
  const vpn = payload.vpnTunnel || {};
  const overallStatus = payload.healthStatus || "ok";
  const overallSev = healthSeverity(overallStatus);

  // Overall status banner (only shown when not ok)
  let bannerHtml = "";
  if (overallSev !== "ok") {
    const bannerClass = overallSev === "critical" ? "health-banner-critical" : "health-banner-warn";
    bannerHtml = `<div class="health-banner ${bannerClass}"><span class="health-banner-icon">${overallSev === "critical" ? "✗" : "!"}</span> ${escapeHtml(overallStatus)}</div>`;
  }

  // Service badges
  const fdSev = ["ok", "warn", "critical"].includes(fd.severity) ? fd.severity : fdSeverity(fd.count, fd.limit);
  const fdLabel = fd.limit ? `FD ${fd.count}/${fd.limit}` : "";

  const badges = [
    { name: "xray", svc: services.xray, sev: services.xray?.running ? (fdSev !== "ok" ? fdSev : "ok") : "critical", extras: [
      services.xray?.listenTcp ? "tcp 61219" : null,
      services.xray?.listenRelayUdp ? "relay 62640" : null,
      fdLabel || null
    ] },
    { name: "sing-box", svc: services.singbox, sev: services.singbox?.running ? "ok" : "critical", extras: [
      services.singbox?.listenUdp ? "udp 61221" : null,
      services.singbox?.listenQuicUdp ? "quic 61222" : null
    ] },
    { name: "self-heal", svc: services.selfheal, sev: services.selfheal?.running ? "ok" : "critical", extras: [] }
  ];

  const badgesHtml = badges.map((item) => {
    if (!item.svc) {
      return `<div class="health-badge health-bad"><span class="health-dot" aria-hidden="true"></span><span class="health-text"><span class="health-name">${escapeHtml(item.name)}</span><span class="health-status">?</span></span></div>`;
    }
    const cls = severityClass(item.sev);
    const status = item.svc.running ? T.healthRunning : T.healthStopped;
    const pid = item.svc.pid ? `<span class="health-pid">pid ${escapeHtml(String(item.svc.pid))}</span>` : "";
    const extras = item.extras.filter(Boolean).map((x) => `<span class="health-extra">${escapeHtml(x)}</span>`).join("");
    return `<div class="health-badge ${cls}">
      <span class="health-dot" aria-hidden="true"></span>
      <span class="health-text">
        <span class="health-name">${escapeHtml(item.name)}</span>
        <span class="health-status">${escapeHtml(status)}</span>
      </span>
      ${pid}
      ${extras ? `<span class="health-extra">${extras}</span>` : ""}
    </div>`;
  }).join("");

  // VPN tunnel block
  const vpnSev = vpnSeverity(vpn, services);
  const vpnCls = severityClass(vpnSev);
  const vpnTransport = String(vpn.transport || "tcp").toUpperCase();
  const vpnActivity = String(vpn.transport || "tcp").toLowerCase() === "udp"
    ? (vpn.total || 0)
    : (vpn.established || 0);
  const vpnActivityWarn = String(vpn.transport || "tcp").toLowerCase() === "tcp" && vpnActivity === 0;
  const vpnHtml = `<div class="health-badge ${vpnCls}">
    <span class="health-dot" aria-hidden="true"></span>
    <span class="health-text">
      <span class="health-name">VPN tunnel</span>
      <span class="health-status">${escapeHtml([vpn.protocol, vpn.host, vpn.alpn, vpn.download].filter(Boolean).join(" · ") || "—")}</span>
    </span>
    <span class="health-extra health-metric ${vpnActivityWarn ? "metric-warn" : ""}">upstream ${escapeHtml(vpnTransport)}: ${vpnActivity}</span>
    ${(vpn.finWait || 0) > 0 ? `<span class="health-extra health-metric ${(vpn.finWait || 0) >= 20 ? "metric-warn" : ""}">FIN_WAIT: ${vpn.finWait}</span>` : ""}
    ${(vpn.orphanFin || 0) > 0 ? `<span class="health-extra health-metric ${(vpn.orphanFin || 0) >= 20 ? "metric-crit" : ""}">orphan FIN: ${vpn.orphanFin}</span>` : ""}
  </div>`;

  // Conntrack block
  const ctSev = ctSeverity(ct.count || 0, ct.max || 0);
  const ctCls = severityClass(ctSev);
  const ctPct = ct.max ? Math.round((ct.count / ct.max) * 100) : null;
  const ctHtml = `<div class="health-badge ${ctCls}">
    <span class="health-dot" aria-hidden="true"></span>
    <span class="health-text">
      <span class="health-name">conntrack</span>
      <span class="health-status">${ct.count || 0}${ct.max ? ` / ${ct.max}` : ""}</span>
    </span>
    ${ctPct !== null ? `<span class="health-extra">${ctPct}%</span>` : ""}
  </div>`;

  els.healthBadges.innerHTML = bannerHtml + badgesHtml + vpnHtml + ctHtml;

  // checks.* is a tri-state string: "ok" | "fail" | "na". Legacy backend
  // returned booleans (true/false) — normalize them so the UI works
  // against both old and new backends while a rolling upgrade is in
  // progress.
  const normStatus = (v) => {
    if (v === true) return "ok";
    if (v === false) return "fail";
    if (v === "ok" || v === "fail" || v === "na") return v;
    return "fail";
  };
  const checkRows = [
    { label: T.healthCheckTproxy, status: normStatus(checks.tproxyRuleAtEnd) },
    { label: T.healthCheckIpRule, status: normStatus(checks.ipRuleMasked) },
    { label: T.healthCheckUdpIpset, status: normStatus(checks.udpIpsetExists),
      extra: sizes.udpRoute != null ? `${sizes.udpRoute} ${T.cidrShort}` : null },
    { label: T.healthCheckBypassIpset, status: normStatus(checks.bypassIpsetExists),
      extra: sizes.bypass != null ? `${sizes.bypass} ${T.cidrShort}` : null }
  ];
  els.healthChecks.innerHTML = checkRows.map((row) => {
    const cls = { ok: "check-ok", fail: "check-bad", na: "check-na" }[row.status];
    const mark = { ok: "✓", fail: "✗", na: "—" }[row.status];
    const text = { ok: T.healthCheckPass, fail: T.healthCheckFail, na: T.healthCheckNa || "не требуется" }[row.status];
    const extra = row.extra ? escapeHtml(row.extra) : "";
    return `<div class="check-row ${cls}"><span class="check-mark">${mark}</span><span class="check-label">${escapeHtml(row.label)}</span><span class="check-extra">${extra}</span><span class="check-status">${escapeHtml(text)}</span></div>`;
  }).join("");
}

// Exit IP check — runs every 60s, logs last 20 results
const EXIT_IP_LOG = [];
const EXIT_IP_MAX_LOG = 20;
let exitIpTimer = null;
let lastKnownVpnIp = null;

async function checkExitIp() {
  if (!els.exitIpRow) return;
  const ts = new Date().toLocaleTimeString();
  let ip = null;
  let err = null;
  try {
    const res = await fetchWithTimeout("https://api.ipify.org?format=json", { cache: "no-cache" }, 8000);
    const json = await res.json();
    ip = json.ip || null;
  } catch (e) {
    err = e.message || "timeout";
  }

  // Resolve VPN server IP from stack-info cache if available
  if (!lastKnownVpnIp) {
    try {
      const si = await fetchWithTimeout(STACK_INFO_URL, { cache: "no-store" }, 8000).then(r => r.json());
      lastKnownVpnIp = si?.vpn?.exitIp || null;
    } catch (_) {}
  }

  const entry = { ts, ip, err };
  EXIT_IP_LOG.unshift(entry);
  if (EXIT_IP_LOG.length > EXIT_IP_MAX_LOG) EXIT_IP_LOG.pop();

  renderExitIpRow();
}

function renderExitIpRow() {
  if (!els.exitIpRow) return;
  const latest = EXIT_IP_LOG[0];
  if (!latest) { els.exitIpRow.innerHTML = ""; return; }

  const isVpn = lastKnownVpnIp && latest.ip && latest.ip === lastKnownVpnIp;
  const isErr = !!latest.err;
  const isDirect = !isErr && !isVpn && lastKnownVpnIp;

  const statusCls = isErr ? "exit-ip-err" : isVpn ? "exit-ip-vpn" : isDirect ? "exit-ip-direct" : "exit-ip-unknown";
  const statusIcon = isErr ? "✗" : isVpn ? "✓" : isDirect ? "!" : "?";
  const statusText = isErr ? `${T.exitError}: ${latest.err}` : isVpn ? `${T.exitVpnPrefix.replace(/:$/, "")} (${latest.ip})` : isDirect ? formatMessage(T.exitDirect, { ip: latest.ip }) : (latest.ip || "—");

  const logRows = EXIT_IP_LOG.map((e, i) => {
    const cls = e.err ? "exit-log-err" : (lastKnownVpnIp && e.ip === lastKnownVpnIp) ? "exit-log-vpn" : (lastKnownVpnIp && e.ip) ? "exit-log-direct" : "";
    const dot = e.err ? "✗" : (lastKnownVpnIp && e.ip === lastKnownVpnIp) ? "✓" : "!";
    return `<div class="exit-log-row ${cls}"><span class="exit-log-dot">${dot}</span><span class="exit-log-ts">${escapeHtml(e.ts)}</span><span class="exit-log-ip">${escapeHtml(e.ip || e.err || "—")}</span></div>`;
  }).join("");

  els.exitIpRow.innerHTML = `
    <div class="exit-ip-header">
      <div class="exit-ip-current ${statusCls}">
        <span class="exit-ip-icon">${statusIcon}</span>
        <span class="exit-ip-label">exit IP</span>
        <span class="exit-ip-value">${escapeHtml(statusText)}</span>
        <span class="exit-ip-time">${escapeHtml(latest.ts)}</span>
      </div>
      ${lastKnownVpnIp ? `<span class="exit-ip-expected">${escapeHtml(T.exitVpnPrefix)} ${escapeHtml(lastKnownVpnIp)}</span>` : ""}
    </div>
    ${EXIT_IP_LOG.length > 1 ? `<div class="exit-ip-log">${logRows}</div>` : ""}
  `;
}

let exitIpVisibilityBound = false;
function startExitIpCheck() {
  // bootstrap() runs on every fresh load AND every re-login. Without clearing
  // the previous interval, each re-login adds another checkExitIp() timer —
  // the request rate grows over time and health-check pressure on the CGI
  // increases each cycle.
  if (exitIpTimer) clearInterval(exitIpTimer);
  // Reset cached VPN exit-IP so a profile switch / re-login doesn't keep
  // the previous session's IP as "known" and mislabel new checks.
  lastKnownVpnIp = null;
  EXIT_IP_LOG.length = 0;
  checkExitIp();
  exitIpTimer = setInterval(() => {
    // Skip while the tab is hidden — no point burning a third-party fetch
    // and a CGI health-check every minute for a panel nobody's looking at.
    if (document.hidden) return;
    checkExitIp();
  }, 60000);
  // When the user returns to the tab, refresh immediately instead of
  // waiting up to a minute for the next tick.
  if (!exitIpVisibilityBound) {
    exitIpVisibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) checkExitIp();
    });
  }
}

async function fetchStackInfo() {
  const response = await fetchWithTimeout(STACK_INFO_URL, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(response.status === 401 ? AUTH_REQUIRED_MESSAGE : `HTTP ${response.status}`);
  }
  return response.json();
}

const toastState = { container: null, nextId: 0, items: new Map() };

function ensureToastContainer() {
  if (toastState.container && document.body.contains(toastState.container)) return toastState.container;
  const el = document.createElement("div");
  el.className = "toast-container";
  document.body.appendChild(el);
  toastState.container = el;
  return el;
}

function showToast(text, opts) {
  opts = opts || {};
  const kind = opts.kind || "info";
  const id = ++toastState.nextId;
  const persistent = kind === "progress" || opts.persistent === true;
  const ttl = opts.ttl != null ? opts.ttl : 3200;

  const container = ensureToastContainer();
  const node = document.createElement("div");
  node.className = `toast toast-${kind}`;
  node.innerHTML = `<span class="toast-icon" aria-hidden="true"></span><span class="toast-text"></span>`;
  node.querySelector(".toast-text").textContent = text;
  container.appendChild(node);

  let timer;
  let currentKind = kind;
  const dismiss = () => {
    if (timer) clearTimeout(timer);
    node.classList.add("toast-dismissing");
    setTimeout(() => { node.remove(); toastState.items.delete(id); }, 220);
  };
  const handle = {
    id,
    update(newText, newKind) {
      if (newText != null) node.querySelector(".toast-text").textContent = newText;
      if (newKind && newKind !== currentKind) {
        node.classList.remove(`toast-${currentKind}`);
        node.classList.add(`toast-${newKind}`);
        currentKind = newKind;
        if (newKind !== "progress") {
          if (timer) clearTimeout(timer);
          timer = setTimeout(dismiss, ttl);
        }
      }
    },
    dismiss
  };
  toastState.items.set(id, handle);
  if (!persistent) timer = setTimeout(dismiss, ttl);
  node.addEventListener("click", dismiss);
  return handle;
}

function fmtUptime(sec) {
  if (!sec || sec < 0) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtBytesKb(kb) {
  if (!kb || kb <= 0) return "—";
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  if (kb >= 1024) return `${(kb / 1024).toFixed(0)} MB`;
  return `${kb} KB`;
}
function fmtKbPair(used, total) {
  if (!total || total <= 0) return "—";
  if (total >= 1024 * 1024) return `${(used / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} GB`;
  if (total >= 1024) return `${Math.round(used / 1024)} / ${Math.round(total / 1024)} MB`;
  return `${used} / ${total} KB`;
}

async function renderStackInfo() {
  if (!els.stackInfo) return;
  let payload;
  try {
    payload = await fetchStackInfo();
  } catch (error) {
    els.stackInfo.innerHTML = `<div class="health-error">${escapeHtml(T.stackInfoFetchFailed || "Failed to load stack info")}: ${escapeHtml(error.message)}</div>`;
    return;
  }
  const v = payload.versions || {};
  const vpn = payload.vpn || {};
  const net = payload.network || {};
  const xk = payload.xkeen || {};
  const rt = payload.runtime || {};
  const r = payload.resources || {};

  const policyLabel = xk.policyDescription
    ? `${xk.policyName || "?"} · ${xk.policyDescription}`
    : (xk.policyName || "—");
  const memTxt = (r.memAvailKb && r.memTotalKb)
    ? fmtKbPair(r.memTotalKb - r.memAvailKb, r.memTotalKb)
    : "—";
  const diskTxt = (r.diskAvailKb && r.diskTotalKb)
    ? fmtKbPair(r.diskUsedKb || 0, r.diskTotalKb)
    : "—";
  const ctTxt = r.conntrackMax ? `${r.conntrackCount} / ${r.conntrackMax}` : "—";
  const fdTxt = r.xrayFdLimit ? `${r.xrayFd} / ${r.xrayFdLimit}` : "—";

  const sections = [
    {
      title: T.stackVersions || "Версии",
      rows: [
        [T.stackXrayVer || "xray", v.xray || "—"],
        [T.stackSingboxVer || "sing-box", v.singbox || "—"],
        [T.stackKernel || "ядро", `${v.kernel || ""} (${v.hostname || ""})`.trim()],
        [T.stackUptime || "uptime", fmtUptime(v.uptimeSec)]
      ]
    },
    {
      title: T.stackVpnSection || "VPN",
      rows: [
        [T.stackVpnHost || "сервер", vpn.host ? `${vpn.host}:${vpn.port}` : "—"],
        [T.stackVpnExitIp || "exit IP", vpn.exitIp || "—"],
        [T.stackVpnSni || "TLS / Reality SNI", vpn.sni || "—"]
      ]
    },
    {
      title: T.stackNetSection || "Сеть",
      rows: [
        [T.stackWanIface || "WAN-интерфейс", net.wanIface || "—"],
        [T.stackWanIp || "WAN IP", net.wanIp || "—"],
        [T.stackGw || "Default gateway", net.gateway || "—"],
        [T.stackLan || "LAN сеть", net.lanNet || "—"]
      ]
    },
    {
      title: T.stackXkeenSection || "xkeen",
      rows: [
        [T.stackPolicy || "policy", policyLabel],
        [T.stackMark || "mark", xk.mark ? `0x${xk.mark}` : "—"],
        [T.stackTproxyPort || "TPROXY UDP", String(xk.tproxyUdp || "—")],
        [T.stackRedirectPort || "REDIRECT TCP", String(xk.redirectTcp || "—")],
        [T.stackSsRelay || "SS-relay", xk.ssRelay || "—"]
      ]
    },
    {
      title: T.stackRuntimeSection || "Runtime",
      rows: [
        [T.stackSelfhealInterval || "self-heal интервал", formatMessage(T.stackSecondsFmt || "{n} sec", { n: rt.selfhealIntervalSec || 0 })],
        [T.stackLogRotate || "ротация логов", T.stackLogRotateValue || "раз в сутки"],
        [T.stackBackupRetention || "хранение бэкапов", formatMessage(T.stackBackupRetentionValue || "{n} последних копий", { n: rt.backupRetention || 0 })],
        [T.stackFdThresh || "FD warn / critical", rt.fdWarnPercent
          ? `${rt.fdWarnPercent}% / ${rt.fdCriticalPercent}%`
          : `${rt.fdWarn || 0} / ${rt.fdCritical || 0}`]
      ]
    },
    {
      title: T.stackResourcesSection || "Ресурсы",
      rows: [
        [T.stackMem || "память", memTxt],
        [T.stackDisk || "диск", diskTxt, r.diskMount || null],
        [T.stackConntrack || "conntrack", ctTxt],
        [T.stackXrayFd || "xray FD", fdTxt]
      ]
    }
  ];

  els.stackInfo.innerHTML = sections.map((section) => `
    <div class="stack-section">
      <div class="stack-section-title">${escapeHtml(section.title)}</div>
      <dl class="stack-dl">
        ${section.rows.map((row) => {
          const k = row[0];
          const v = row[1];
          const note = row[2];
          const noteHtml = note ? `<small>${escapeHtml(String(note))}</small>` : "";
          return `<dt>${escapeHtml(k)}</dt><dd><span class="stack-value" title="${escapeHtml(T.stackCopyHint || "Кликни — скопировать")}">${escapeHtml(String(v))}</span>${noteHtml}</dd>`;
        }).join("")}
      </dl>
    </div>
  `).join("");

  els.stackInfo.querySelectorAll(".stack-value").forEach((node) => {
    node.addEventListener("click", async () => {
      const text = node.textContent || "";
      if (!text || text === "—") return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        }
        const original = node.textContent;
        node.classList.add("stack-value-copied");
        node.textContent = T.logsCopiedDone || "Скопировано";
        setTimeout(() => {
          node.classList.remove("stack-value-copied");
          node.textContent = original;
        }, 1100);
      } catch (_e) { /* noop */ }
    });
  });
}

async function fetchHealth() {
  const response = await fetchWithTimeout(HEALTH_URL, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(response.status === 401 ? AUTH_REQUIRED_MESSAGE : `HTTP ${response.status}`);
  }
  return response.json();
}

async function fetchLogs(svc, lines) {
  const url = `${LOGS_URL}&svc=${encodeURIComponent(svc)}&n=${encodeURIComponent(lines)}`;
  const response = await fetchWithTimeout(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(response.status === 401 ? AUTH_REQUIRED_MESSAGE : `HTTP ${response.status}`);
  }
  return response.text();
}

async function restartService(svc) {
  const response = await fetchWithTimeout(RESTART_SVC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ svc })
  });
  return await parseResponseOrThrow(response);
}

async function probeProxy(config) {
  if (!canActivate(config)) throw new Error(T.masqueDisabled);
  const tunnel = config.network === "xhttp" || config.protocol === "masque" || config.protocol === "hysteria2";
  const docs = tunnel ? await prepareProxyDocuments(getActiveProfile()) : null;
  const response = await fetchWithTimeout(PROBE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify({
      address: config.address,
      port: Number(config.port),
      tunnel: docs?.outbounds.outbounds[0],
      hy2: docs?.singbox.outbounds.find(item => item.type === "hysteria2")
    })
  });
  return await parseResponseOrThrow(response);
}

async function exchangeLogin(step, payload = {}) {
  const response = await fetchWithTimeout("./api/routing.cgi?kind=auth-exchange", {
    method: "POST", cache: "no-store", credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, step })
  });
  if (response.status === 401 && (step === "proof" || step === "finish")) {
    throw new Error(T.authRejected);
  }
  if (!response.ok) throw new Error(T.authUnavailable);
  return parseResponseOrThrow(response);
}

async function loginToRouter(login, password) {
  const safeLogin = String(login || "").trim();
  const safePassword = String(password || "");
  if (!safeLogin || !safePassword) {
    throw new Error(T.loginRequiredFill || "Enter both login and password");
  }

  const { method } = await exchangeLogin("methods");
  if (method === "ndw4") {
    return ndw4SignIn(safeLogin, safePassword, exchangeLogin);
  }
  if (method !== "ndw2") throw new Error(T.authUnavailable);
  const response = await fetchWithTimeout(LOGIN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify({
      loginB64: encodeBase64Unicode(safeLogin),
      passwordB64: encodeBase64Unicode(safePassword)
    })
  });
  if (response.status === 401) throw new Error(T.authRejected);
  return await parseResponseOrThrow(response);
}

async function logoutFromRouter() {
  const response = await fetchWithTimeout(LOGOUT_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    },
    body: "{}"
  });
  return await parseResponseOrThrow(response);
}

function render() {
  if (!state) return;
  applyTranslations();
  renderProfiles();
  const profile = getActiveProfile();
  if (!profile) return;
  els.profileName.value = profile.name;
  els.domainStrategy.value = profile.domainStrategy;
  els.fallbackOutbound.value = profile.fallbackOutbound;
  renderProxyConfig(profile);
  renderProxiesPanel(profile);

  renderGroups();
  renderPreview();
  renderApplyStatus();
}

function renderProfiles() {
  const profiles = state.profiles || [];
  els.activeProfile.innerHTML = "";
  for (const profile of profiles) {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = profile.name;
    els.activeProfile.appendChild(option);
  }

  if (!profiles.some((profile) => profile.id === state.activeProfileId) && profiles[0]) {
    state.activeProfileId = profiles[0].id;
  }
  els.activeProfile.value = state.activeProfileId || "";
}

// UI-only state: which group cards the user has expanded. Not persisted
// in state.json — kept in a module-level Map so add/remove/duplicate a
// group doesn't collapse all previously-expanded cards.
const groupExpanded = new Map();

function serviceLabels() {
  return AntiGoblinServices.labels[currentLang] || AntiGoblinServices.labels.ru;
}

async function openServicePicker(groupId) {
  const profile = getActiveProfile();
  if (!profile) return;
  const group = profile.groups.find((g) => g.id === groupId);
  const labels = serviceLabels();
  const selected = new Set(group?.serviceIds || []);
  let category = "all", showAll = false, geoReady = false;
  const dialog = document.createElement("dialog");
  dialog.className = "service-picker";
  dialog.setAttribute("aria-labelledby", "servicePickerTitle");
  dialog.innerHTML = `<form>
    <div class="service-picker-head"><h2 id="servicePickerTitle">${escapeHtml(labels.title)}</h2><button type="button" data-cancel>${escapeHtml(labels.cancel)}</button></div>
    <label><span>${escapeHtml(labels.search)}</span><input type="search" data-search autocomplete="off"></label>
    <div class="service-categories">${["all","ai","social","media","games","work","ecosystems"].map((id) => `<button type="button" data-category="${id}" aria-pressed="${id === category}">${escapeHtml(labels[id])}</button>`).join("")}</div>
    <div class="service-picker-grid" data-choices></div>
    <button type="button" data-more>${escapeHtml(labels.more)}</button>
    <div class="grid two service-picker-fields"><label><span>${escapeHtml(labels.name)}</span><input data-name value="${escapeHtml(group?.name || labels.group)}"></label>
    <label><span>${escapeHtml(labels.route)}</span><select data-route><option value="vless-reality">${escapeHtml(labels.vpn)}</option><option value="bypass">${escapeHtml(labels.bypass)}</option></select></label></div>
    <div data-voice-block hidden><label class="toggle"><input type="checkbox" data-voice><span>${escapeHtml(labels.voice)}</span></label><p class="service-hint">${escapeHtml(labels.voiceHint)}</p></div>
    <p class="service-hint" data-geo role="status">${escapeHtml(labels.checking)}</p><button type="button" data-update hidden>${escapeHtml(T.geodataUpdate)}</button>
    <div class="service-picker-footer"><span data-count aria-live="polite"></span><button class="primary" type="submit" data-submit disabled>${escapeHtml(group ? labels.apply : labels.add)}</button></div>
    </form>`;
  const form = dialog.querySelector("form");
  const query = dialog.querySelector("[data-search]");
  const voice = dialog.querySelector("[data-voice]");
  voice.checked = group?.serviceVoiceEnabled !== false;
  dialog.querySelector("[data-route]").value = group?.outboundTag === "bypass" ? "bypass" : "vless-reality";
  const refresh = () => {
    const search = query.value.trim().toLowerCase();
    const items = AntiGoblinServices.catalog.filter((s) => (category === "all" || s.category === category)
      && (!search || s.name.toLowerCase().includes(search))
      && (category !== "all" || search || showAll || s.popular));
    dialog.querySelector("[data-choices]").innerHTML = items.length ? items.map((s) => `<label class="service-choice"><input type="checkbox" data-service="${s.id}" ${selected.has(s.id) ? "checked" : ""}><span><strong>${escapeHtml(s.name)}</strong><small>${escapeHtml(AntiGoblinServices.scope(s, currentLang))}</small></span></label>`).join("") : `<p>${escapeHtml(labels.empty)}</p>`;
    dialog.querySelectorAll("[data-category]").forEach((b) => b.setAttribute("aria-pressed", String(category === b.dataset.category)));
    dialog.querySelector("[data-more]").hidden = showAll || category !== "all" || !!search;
    dialog.querySelector("[data-count]").textContent = `${labels.selected}: ${selected.size}`;
    dialog.querySelector("[data-voice-block]").hidden = !selected.has("discord");
    dialog.querySelector("[data-submit]").disabled = !selected.size || !geoReady;
  };
  const checkGeo = async () => {
    try {
      const response = await fetchWithTimeout(GEODATA_STATUS_URL, { cache: "no-store" }, 15000);
      const payload = await parseResponseOrThrow(response);
      geoReady = payload.installed === true;
      dialog.querySelector("[data-geo]").textContent = geoReady ? labels.geoReady : labels.geoMissing;
      dialog.querySelector("[data-update]").hidden = geoReady;
    } catch (error) {
      geoReady = false;
      dialog.querySelector("[data-geo]").textContent = `${labels.geoFailed} ${String(error.message || error).slice(0, 100)}`;
      if (isAuthError(error)) { dialog.close(); showAuthOverlay(AUTH_LOGIN_HINT); }
    }
    refresh();
  };
  dialog.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.hasAttribute("data-cancel")) dialog.close();
    if (button.dataset.category) { category = button.dataset.category; refresh(); }
    if (button.hasAttribute("data-more")) { showAll = true; refresh(); }
  });
  dialog.addEventListener("change", (event) => {
    const id = event.target.dataset.service;
    if (id) { event.target.checked ? selected.add(id) : selected.delete(id); refresh(); dialog.querySelector(`[data-service="${id}"]`)?.focus(); }
  });
  query.addEventListener("input", refresh);
  dialog.querySelector("[data-update]").addEventListener("click", async (event) => {
    event.target.disabled = true;
    await updateGeodata();
    if (dialog.isConnected) { await checkGeo(); event.target.disabled = false; }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!selected.size || !geoReady) return;
    const current = state.profiles.find((p) => p.id === profile.id);
    if (!current) { dialog.close(); return; }
    const live = groupId ? current.groups.find((g) => g.id === groupId) : createEmptyGroup();
    if (!live) { dialog.close(); return; }
    const merged = AntiGoblinServices.selectServices(live, [...selected], {
      voiceEnabled: voice.checked, voiceCidrs: AntiGoblinServices.localVoiceCidrs(current)
    });
    merged.name = dialog.querySelector("[data-name]").value.trim() || labels.group;
    merged.outboundTag = dialog.querySelector("[data-route]").value;
    if (groupId) current.groups = current.groups.map((g) => g.id === groupId ? merged : g);
    else current.groups.unshift(merged);
    groupExpanded.set(merged.id, true);
    dialog.close();
    persistAndRender();
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.appendChild(dialog);
  refresh(); dialog.showModal(); query.focus();
  await checkGeo();
}

function renderGroupServices(group, card) {
  if (typeof AntiGoblinServices === "undefined") return;
  const labels = serviceLabels();
  const section = document.createElement("div");
  section.className = "group-services";
  const ids = group.serviceIds || [];
  section.innerHTML = `<div class="service-chips">${ids.map((id) => `<button type="button" data-remove-service="${escapeHtml(id)}" aria-label="${escapeHtml(labels.remove + ' ' + (AntiGoblinServices.get(id)?.name || id))}">${escapeHtml(AntiGoblinServices.get(id)?.name || id)} ×</button>`).join("")}</div>
    <button type="button" data-edit-services>${escapeHtml(ids.length ? labels.edit : labels.add)}</button>`;
  section.querySelector("[data-edit-services]").addEventListener("click", () => openServicePicker(group.id));
  section.querySelectorAll("[data-remove-service]").forEach((b) => b.addEventListener("click", () => {
    const profile = getActiveProfile();
    const live = profile?.groups.find((g) => g.id === group.id);
    if (!live) return;
    const next = AntiGoblinServices.selectServices(live, live.serviceIds.filter((id) => id !== b.dataset.removeService));
    profile.groups = profile.groups.map((g) => g.id === group.id ? next : g);
    persistAndRender();
  }));
  if (Array.isArray(group.serviceIds)) {
    const rules = document.createElement("details");
    rules.className = "service-rules";
    rules.innerHTML = `<summary>${escapeHtml(labels.rules)}</summary><ul>${ids.map((id) => {
      const service = AntiGoblinServices.get(id);
      return `<li><strong>${escapeHtml(service?.name || id)}</strong> — ${escapeHtml(service ? AntiGoblinServices.scope(service, currentLang) : id)}</li>`;
    }).join("")}</ul><pre></pre>`;
    const manual = new Set([...(group.serviceManualDomains || []), ...(group.serviceManualCidrs || [])]);
    rules.querySelector("pre").textContent = [...group.domains, ...group.cidrs].filter((v) => !manual.has(v)).join("\n");
    section.appendChild(rules);
    if (ids.includes("discord")) {
      const note = document.createElement("p");
      note.className = "service-hint";
      note.textContent = labels.voiceHint;
      section.appendChild(note);
    }
    const manualGrid = card.querySelector(".group-body > .grid:last-child");
    const details = document.createElement("details");
    details.className = "service-extra";
    details.innerHTML = `<summary>${escapeHtml(labels.extra)}</summary>`;
    manualGrid.replaceWith(details); details.appendChild(manualGrid);
  }
  card.querySelector(".group-body").prepend(section);
}

function renderGroups() {
  const profile = getActiveProfile();
  els.groups.innerHTML = "";

  if (!profile || !Array.isArray(profile.groups) || !profile.groups.length) {
    els.groups.innerHTML = `<div class="empty-box">${escapeHtml(T.noGroups)}</div>`;
    pushDebug("renderGroups: empty");
    return;
  }

  for (const group of profile.groups) {
    const card = document.createElement("article");
    card.className = "group-card";
    card.dataset.groupId = group.id;
    card.innerHTML = `
      <div class="group-head">
        <div class="group-head-main">
          <button class="collapse-toggle" type="button" aria-expanded="true">▾</button>
          <input class="group-name" type="text" placeholder="${escapeHtml(T.newGroup)}">
        </div>
        <div class="group-head-actions">
          <input class="group-route-import-file" type="file" accept=".json,.txt,application/json,text/plain" hidden>
          <button class="group-route-import" type="button">${escapeHtml(T.importRoutesBtn)}</button>
          <label class="toggle">
            <input class="group-enabled" type="checkbox">
            <span>${escapeHtml(T.active)}</span>
          </label>
          <button class="danger remove-group" type="button">${escapeHtml(T.remove)}</button>
        </div>
      </div>
      <div class="group-summary"></div>
      <div class="group-body">
        <div class="grid two">
          <label>
            <span>${escapeHtml(T.trafficTypeLabel)}</span>
            <select class="group-outbound">
              <option value="vless-reality">${escapeHtml(T.trafficTypeVpn)}</option>
              <option value="bypass">${escapeHtml(T.trafficTypeBypass)}</option>
            </select>
          </label>
          <label>
            <span>${escapeHtml(T.comment)}</span>
            <input class="group-note" type="text" placeholder="${escapeHtml(T.commentPlaceholder)}">
          </label>
        </div>
        <div class="grid two">
          <label>
            <span>${escapeHtml(T.domains)}</span>
            <textarea class="group-domains" rows="9" placeholder="chatgpt.com&#10;geosite:youtube"></textarea>
          </label>
          <label>
            <span>${escapeHtml(T.cidr)}</span>
            <textarea class="group-cidrs" rows="9" placeholder="${escapeHtml("140.82.112.0/20\n20.199.39.0/24\n\n" + (T.cidrPlaceholder || "# 0.0.0.0/0 — full IPv4 catch-all"))}"></textarea>
          </label>
        </div>
      </div>
    `;

    const collapseBtn = card.querySelector(".collapse-toggle");
    const bodyEl = card.querySelector(".group-body");
    const nameEl = card.querySelector(".group-name");
    const noteEl = card.querySelector(".group-note");
    const enabledEl = card.querySelector(".group-enabled");
    const outboundEl = card.querySelector(".group-outbound");
    const domainsEl = card.querySelector(".group-domains");
    const cidrsEl = card.querySelector(".group-cidrs");
    const importRoutesBtn = card.querySelector(".group-route-import");
    const importRoutesFile = card.querySelector(".group-route-import-file");
    const removeBtn = card.querySelector(".remove-group");

    // Restore expanded/collapsed state per group id so re-render (from
    // add/remove/rename group) doesn't collapse everything again.
    let collapsed = !groupExpanded.get(group.id);
    const setCollapsed = (value) => {
      collapsed = value;
      groupExpanded.set(group.id, !collapsed);
      card.classList.toggle("collapsed", collapsed);
      bodyEl.hidden = collapsed;
      collapseBtn.textContent = collapsed ? "▸" : "▾";
      collapseBtn.setAttribute("aria-expanded", String(!collapsed));
    };

    nameEl.value = group.name;
    noteEl.value = group.note || "";
    enabledEl.checked = group.enabled;
    outboundEl.value = group.outboundTag;
    domainsEl.value = (group.serviceManualDomains || group.domains).join("\n");
    cidrsEl.value = (group.serviceManualCidrs || group.cidrs).join("\n");
    renderGroupServices(group, card);

    collapseBtn.addEventListener("click", () => setCollapsed(!collapsed));
    nameEl.addEventListener("input", () => updateGroup(group.id, { name: nameEl.value }));
    noteEl.addEventListener("input", () => updateGroup(group.id, { note: noteEl.value }));
    enabledEl.addEventListener("change", () => {
      updateGroup(group.id, { enabled: enabledEl.checked });
      enabledEl.checked = profile.groups.find((g) => g.id === group.id)?.enabled !== false;
    });
    outboundEl.addEventListener("change", () => updateGroup(group.id, { outboundTag: outboundEl.value }));
    domainsEl.addEventListener("input", () => updateGroup(group.id, { domains: splitLinesOrCsv(domainsEl.value) }));
    cidrsEl.addEventListener("input", () => updateGroup(group.id, { cidrs: splitLinesOrCsv(cidrsEl.value) }));
    importRoutesBtn.addEventListener("click", () => importRoutesFile.click());
    importRoutesFile.addEventListener("change", async () => {
      const file = importRoutesFile.files?.[0];
      if (!file) return;
      importRoutesBtn.disabled = true;
      try {
        const imported = parseRouteListText(await file.text());
        if (!imported.domains.length && !imported.cidrs.length) {
          showToast(T.importRoutesEmpty, { kind: "error", ttl: 4500 });
          return;
        }
        const live = profile.groups.find((g) => g.id === group.id) || group;
        const domains = dedupeDomainsList([...(live.serviceManualDomains || live.domains || []), ...imported.domains]);
        const cidrs = dedupeCidrsList([...(live.serviceManualCidrs || live.cidrs || []), ...imported.cidrs]);
        domainsEl.value = domains.join("\n");
        cidrsEl.value = cidrs.join("\n");
        updateGroup(group.id, { domains, cidrs });
        showToast(formatMessage(T.importRoutesDone, {
          domains: imported.domains.length,
          cidrs: imported.cidrs.length
        }), { kind: "success", ttl: 4500 });
      } catch (error) {
        showToast(formatMessage(T.importRoutesFailed, {
          error: String(error?.message || error).slice(0, 160)
        }), { kind: "error", ttl: 5000 });
      } finally {
        importRoutesFile.value = "";
        importRoutesBtn.disabled = false;
      }
    });
    domainsEl.addEventListener("blur", () => {
      const raw = splitLinesOrCsv(domainsEl.value);
      const part = partitionList(raw, looksLikeDomain);
      const after = dedupeDomainsList(part.valid);
      const dedupRemoved = part.valid.length - after.length;
      const changed = (after.length !== raw.length) || part.invalid.length > 0;
      if (changed) {
        domainsEl.value = after.join("\n");
        updateGroup(group.id, { domains: after });
        if (part.invalid.length > 0) {
          showToast(
            formatMessage(T.toastInvalidDomains || "Удалены не-домены: {list}", { list: part.invalid.slice(0, 3).join(", ") + (part.invalid.length > 3 ? "…" : "") }),
            { kind: "error", ttl: 4500 }
          );
        }
        if (dedupRemoved > 0) {
          showFieldFlash(domainsEl, formatMessage(T.dedupDomainsRemoved, { n: dedupRemoved }));
        }
      }
    });
    cidrsEl.addEventListener("blur", () => {
      const raw = splitLinesOrCsv(cidrsEl.value);
      const part = partitionList(raw, looksLikeIpOrCidr);
      const after = dedupeCidrsList(part.valid);
      const dedupRemoved = part.valid.length - after.length;
      const changed = (after.length !== raw.length) || part.invalid.length > 0;
      if (changed) {
        cidrsEl.value = after.join("\n");
        updateGroup(group.id, { cidrs: after });
        if (part.invalid.length > 0) {
          showToast(
            formatMessage(T.toastInvalidCidrs || "Удалены не-IP/CIDR: {list}", { list: part.invalid.slice(0, 3).join(", ") + (part.invalid.length > 3 ? "…" : "") }),
            { kind: "error", ttl: 4500 }
          );
        }
        if (dedupRemoved > 0) {
          showFieldFlash(cidrsEl, formatMessage(T.dedupCidrsRemoved, { n: dedupRemoved }));
        }
      }
    });
    removeBtn.addEventListener("click", () => {
      profile.groups = profile.groups.filter((item) => item.id !== group.id);
      groupExpanded.delete(group.id);
      persistAndRender();
    });

    // Apply the persisted state (default collapsed for a brand-new group).
    setCollapsed(collapsed);

    els.groups.appendChild(card);
  }
  renderGroupSummaries();
}

function renderPreview() {
  const profile = getActiveProfile();
  if (!profile) return;
  const routing = buildRoutingDocument(profile);
  els.preview.textContent = JSON.stringify(routing, null, 2);

  const activeGroups = profile.groups.filter((group) => group.enabled);
  const bypassGroups = activeGroups.filter((group) => group.outboundTag === "bypass" || group.outboundTag === "direct");
  const vpnGroups = activeGroups.filter((group) => group.outboundTag !== "bypass" && group.outboundTag !== "direct");

  const bypassDomainCount = uniq(bypassGroups.flatMap((group) => group.domains)).length;
  const vpnDomainCount = uniq(vpnGroups.flatMap((group) => group.domains)).length;
  const cidrCount = uniq(activeGroups.flatMap((group) => group.cidrs)).length;

  els.stats.innerHTML = [
    statPill(`${T.groups}: ${profile.groups.length}`),
    statPill(`${T.activeGroups}: ${activeGroups.length}`),
    statPill(`${T.vpnDomains}: ${vpnDomainCount}`),
    statPill(`${T.bypassDomains}: ${bypassDomainCount}`),
    statPill(`${T.cidrShort}: ${cidrCount}`)
  ].join("");
}

function buildRoutingDocument(inputState) {
  const inboundTags = ["redirect"];
  const rules = [];
  rules.push({
    type: "field",
    inboundTag: ["proxy-relay-ss"],
    outboundTag: "vless-reality"
  });
  rules.push({
    type: "field",
    inboundTag: ["socks-in"],
    outboundTag: "vless-reality"
  });

  for (const group of inputState.groups.filter((item) => item.enabled)) {
    const domains = uniq(group.domains);
    const cidrs = uniq(group.cidrs);
    const outboundTag = group.outboundTag === "direct" || group.outboundTag === "bypass"
      ? "direct"
      : group.outboundTag;

    // Catch-all: "0.0.0.0/0" (весь IPv4) или пустая группа означают
    // "весь трафик через этот outbound". В xray это правило без ip/domain
    // фильтра. Гарантирует что пустая группа vless-reality не превращается
    // в тихий no-op.
    const isCatchAll = cidrs.includes("0.0.0.0/0") || (!domains.length && !cidrs.length);
    if (isCatchAll) {
      rules.push({
        type: "field",
        inboundTag: inboundTags,
        outboundTag
      });
      continue;
    }

    if (domains.length) {
      rules.push({
        type: "field",
        inboundTag: inboundTags,
        domain: domains,
        outboundTag
      });
    }

    if (cidrs.length) {
      rules.push({
        type: "field",
        inboundTag: inboundTags,
        ip: cidrs,
        outboundTag
      });
    }
  }

  rules.push({
    type: "field",
    inboundTag: inboundTags,
    outboundTag: inputState.fallbackOutbound || "direct"
  });

  return {
    routing: {
      domainStrategy: inputState.domainStrategy || "IPIfNonMatch",
      rules
    }
  };
}

function updateGroup(id, patch) {
  const profile = getActiveProfile();
  if (!profile) return;
  profile.groups = profile.groups.map((group) => {
    if (group.id !== id) return group;
    const next = { ...group, ...patch };
    if (typeof AntiGoblinServices !== "undefined" && Array.isArray(group.serviceIds)) {
      if (Array.isArray(patch.domains)) next.serviceManualDomains = patch.domains;
      if (Array.isArray(patch.cidrs)) next.serviceManualCidrs = patch.cidrs;
      return AntiGoblinServices.normalizeGroup(next);
    }
    return next;
  });
  persistState();
  renderPreview();
}

function persistAndRender() {
  persistState();
  render();
}

let persistQuotaWarned = false;
function persistState() {
  renderApplyStatus();
  renderGroupSummaries();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    persistQuotaWarned = false;
  } catch (error) {
    // QuotaExceededError, SecurityError (Safari private mode), etc. Drop
    // the write but keep in-memory state alive. Warn once so the user
    // knows their state is not being persisted — otherwise a tab reload
    // silently loses everything since last successful save.
    if (!persistQuotaWarned) {
      persistQuotaWarned = true;
      try {
        showToast(formatMessage(T.persistQuotaError, { name: (error && error.name) || "storage error" }), { kind: "error", ttl: 8000 });
      } catch { /* toast may not be ready yet */ }
      pushDebug(`persistState failed: ${error && error.message}`);
    }
  }
}

function loadState() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return null;

  try {
    return normalizeState(JSON.parse(raw));
  } catch (error) {
    pushDebug(`loadState failed: ${error.message}`);
    return null;
  }
}

async function loadRemoteState() {
  const response = await fetchWithTimeout(STATE_URL, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(response.status === 401 ? AUTH_REQUIRED_MESSAGE : `state fetch failed: ${response.status}`);
  }
  return normalizeState(parseJsonText(await response.text()));
}

async function loadRemoteOutbounds() {
  const response = await fetchWithTimeout(OUTBOUNDS_URL, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(response.status === 401 ? AUTH_REQUIRED_MESSAGE : `outbounds fetch failed: ${response.status}`);
  }
  return parseJsonText(await response.text());
}

function isAuthError(error) {
  const message = String(error?.message || "");
  return /\b401\b/.test(message) || message.includes("router ui authorization required") || message.includes(AUTH_REQUIRED_MESSAGE);
}

// Auth-overlay focus trap and Escape handling. Both listeners are scoped
// to the overlay element itself (not the document) so they can't interfere
// with future modals that might want their own Escape/Tab behaviour.
let authKeydownHandler = null;

function _authFocusables() {
  const card = els.authOverlay && els.authOverlay.querySelector(".auth-card");
  if (!card) return [];
  return Array.from(card.querySelectorAll(
    'input:not([disabled]):not([type="hidden"]), button:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )).filter(element => !element.hidden && element.getClientRects().length);
}

function showAuthOverlay(message = AUTH_LOGIN_HINT) {
  if (!els.authOverlay) return;
  els.authOverlay.hidden = false;
  els.authOverlay.setAttribute("aria-modal", "true");
  els.authOverlay.setAttribute("role", "dialog");
  els.authOverlay.setAttribute("tabindex", "-1");
  els.authLead.textContent = message || AUTH_LOGIN_HINT;
  if (!els.authLogin.value) {
    els.authLogin.value = "admin";
  }
  setAuthStatus("info", "");
  els.authPassword.value = "";
  setTimeout(() => els.authLogin.focus(), 0);
  if (!authKeydownHandler) {
    authKeydownHandler = (event) => {
      if (event.key === "Escape") {
        if (els.authPassword) els.authPassword.value = "";
        setAuthStatus("info", "");
        event.preventDefault();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = _authFocusables();
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        last.focus();
        event.preventDefault();
      } else if (!event.shiftKey && document.activeElement === last) {
        first.focus();
        event.preventDefault();
      }
    };
    els.authOverlay.addEventListener("keydown", authKeydownHandler);
  }
}

function hideAuthOverlay() {
  if (!els.authOverlay) return;
  els.authOverlay.hidden = true;
  els.authPassword.value = "";
  els.authOverlay.removeAttribute("aria-modal");
  els.authOverlay.removeAttribute("role");
  els.authOverlay.removeAttribute("tabindex");
  setAuthStatus("info", "");
  if (authKeydownHandler) {
    els.authOverlay.removeEventListener("keydown", authKeydownHandler);
    authKeydownHandler = null;
  }
}

function setAuthStatus(kind, message) {
  if (!els.authStatus) return;
  if (!message) {
    els.authStatus.hidden = true;
    els.authStatus.textContent = "";
    els.authStatus.className = "probe-status";
    return;
  }
  els.authStatus.hidden = false;
  els.authStatus.className = `probe-status ${kind === "error" ? "error" : kind === "success" ? "success" : ""}`.trim();
  els.authStatus.textContent = message;
}

async function hydrateProxyConfigFromRemote() {
  try {
    const remoteOutbounds = await loadRemoteOutbounds();
    const remoteConfig = extractProxyConfig(remoteOutbounds);
    const remoteMuxConfig = extractMuxConfig(remoteOutbounds);
    if (!remoteConfig && !remoteMuxConfig) return;
    // Only touch the active profile. Other profiles may be empty
    // intentionally (drafts the user is preparing) and copying the same
    // remote key into all of them destroys that intent — and, if the user
    // then edits one, propagates the edits' opposite: they think each
    // profile has its own key while they all still share proxyConfig.
    const profile = getActiveProfile();
    if (!profile) return;
    const current = normalizeProxyConfig(profile.proxyConfig);
    if (remoteConfig && isProxyConfigEmpty(current)) {
      profile.proxyConfig = { ...remoteConfig };
    }
    // If proxies[] is still empty, promote the remote config as proxy[0]
    // so the multi-key panel shows *something* (otherwise the UI says
    // "Add at least one key first" while the router actually has a live
    // outbound). Idempotent: only when proxies is empty AND remoteConfig
    // has enough fields (address + uuid/password).
    const remoteHasAuth = remoteConfig && remoteConfig.address
      && (remoteConfig.uuid || remoteConfig.password || remoteConfig.authorization);
    if (remoteHasAuth && (!profile.proxies || profile.proxies.length === 0)) {
      profile.proxies = profile.proxies || [];
      const promoted = {
        id: `proxy-${newId()}`,
        name: remoteConfig.address || "Imported key",
        source: "manual",
        config: { ...remoteConfig }
      };
      profile.proxies.push(promoted);
      if (!profile.activeProxyId) profile.activeProxyId = promoted.id;
    }
    // extractMuxConfig returns a normalised object even for empty input, so
    // it's always truthy. Only overwrite when the local muxConfig hasn't
    // been touched — otherwise a bootstrap after remote apply would silently
    // reset the user's Mux/XUDP choices to the remote default.
    if (remoteMuxConfig && (!profile.muxConfig || isMuxConfigEmpty(profile.muxConfig))) {
      profile.muxConfig = { ...remoteMuxConfig };
    }
  } catch (error) {
    pushDebug(`hydrateProxyConfigFromRemote failed: ${error.message}`);
  }
}

function parseJsonText(text) {
  return JSON.parse(String(text).replace(/^\uFEFF/, ""));
}

function bindProxyField(element, key, transform = (value) => value) {
  element.addEventListener("input", () => {
    const profile = getActiveProfile();
    if (!profile) return;
    profile.proxyConfig = {
      ...normalizeProxyConfig(profile.proxyConfig),
      [key]: transform(element.value)
    };
    persistState();
  });
}

function bindMuxField(element, key, transform = (value) => value, forcedEvent) {
  if (!element) return;
  const eventName = forcedEvent || (element.tagName === "SELECT" ? "change" : "input");
  element.addEventListener(eventName, () => {
    const profile = getActiveProfile();
    if (!profile) return;
    profile.muxConfig = normalizeMuxConfig({
      ...profile.muxConfig,
      [key]: transform(element.value)
    });
    persistState();
    renderMuxConfig(profile);
  });
}

function renderProxyConfig(profile) {
  const config = normalizeProxyConfig(profile.proxyConfig);
  els.proxyAddress.value = config.address;
  els.proxyPort.value = config.port || "";
  els.proxyUuid.value = config.uuid;
  els.proxyFlow.value = config.flow;
  els.proxyPublicKey.value = config.publicKey;
  els.proxyServerName.value = config.serverName;
  els.proxyShortId.value = config.shortId;
  els.proxyFingerprint.value = config.fingerprint;
  renderMuxConfig(profile);
}

function renderMuxConfig(profile) {
  const noMux = ["masque", "hysteria2"].includes(getActiveProxyConfig(profile).protocol);
  const config = normalizeMuxConfig(profile.muxConfig);
  if (noMux) config.mode = "off";
  if (els.muxMode) els.muxMode.disabled = noMux;
  if (els.muxMode) els.muxMode.value = config.mode;
  if (els.muxUdp443) els.muxUdp443.value = config.xudpProxyUDP443;
  if (els.muxXudpConcurrency) els.muxXudpConcurrency.value = config.xudpConcurrency;

  const numbersHidden = config.mode === "off";
  const numberGrid = els.muxXudpConcurrency?.closest(".mux-number-grid");
  if (numberGrid) numberGrid.hidden = numbersHidden;
  if (els.muxXudpConcurrency) els.muxXudpConcurrency.disabled = config.mode === "off";
  if (els.muxUdp443) els.muxUdp443.disabled = config.mode === "off";
  if (els.muxSummary) els.muxSummary.textContent = muxModeLabel(config.mode);
}

function muxModeLabel(mode) {
  if (mode === "xudp") return T.muxModeXudp || "XUDP only";
  return T.muxModeOff || "Off";
}

function setProbeStatus(kind, message) {
  els.proxyProbeStatus.hidden = false;
  els.proxyProbeStatus.className = `probe-status ${kind}`;
  els.proxyProbeStatus.textContent = message;
}

// --- Multi-key UI: render + CRUD ---

// Tracks which proxy id the manual-key form is currently editing (null = new).
let editingProxyId = null;

function maskUrl(url) {
  // Hide the secret token portion of subscription URLs in the list view.
  // Keeps host + first path segment visible, masks the rest.
  if (!url) return "";
  try {
    const u = new URL(url);
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length === 0) return `${u.host}/`;
    const tailMasked = segs.length > 1 ? `…***` : "***";
    return `${u.host}/${segs[0]}/${tailMasked}`;
  } catch {
    return url.slice(0, 24) + "…";
  }
}

function formatLastFetched(ts) {
  if (!ts) return T.fetchNever || "never fetched";
  const diffMs = Date.now() - ts;
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return T.fetchJustNow || "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return formatMessage(T.fetchMinAgoFmt || "{n} min ago", { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return formatMessage(T.fetchHourAgoFmt || "{n} h ago", { n: hr });
  const days = Math.floor(hr / 24);
  return formatMessage(T.fetchDayAgoFmt || "{n} d ago", { n: days });
}

function securityBadge(config) {
  const sec = (config.security || "none").toLowerCase();
  const net = (config.network || "tcp").toLowerCase();
  const proto = (config.protocol || "vless").toLowerCase();
  const alpn = (Array.isArray(config.alpn) && config.alpn.join("/")) || "auto";
  if (proto === "masque") return "MASQUE CONNECT-IP · " + alpn + " · Mux off" + (masqueAvailable ? "" : " · " + T.masqueDisabled);
  if (net === "xhttp") {
    const down = config.xhttpExtra?.downloadSettings;
    const paths = down ? "Split ↑" + alpn + " ↓" + down.tlsSettings.alpn.join("/") : alpn;
    return proto + " · XHTTP " + paths + " · " + (config.mode || "auto");
  }
  if (proto === "hysteria2") return "hy2+tls+quic";
  return `${proto}+${sec}+${net}`;
}

function renderProxiesPanel(profile) {
  if (!profile) return;
  renderSubscriptionsList(profile);
  renderManualKeysList(profile);
  renderActiveProxyList(profile);
}

function subscriptionHwidControl(id, checked, disabled = false) {
  return `<div class="subscription-hwid">
    <label class="subscription-auto-toggle">
      <input type="checkbox" data-act="toggle-hwid" data-id="${escapeHtml(id)}"${checked ? " checked" : ""}${disabled ? " disabled" : ""}>
      <span>${escapeHtml(T.subHwid)}</span>
    </label>
    <div class="hwid-info">
      <span>${escapeHtml(T.subHwidHint)}</span>
      <button type="button" class="hwid-show">${escapeHtml(T.subHwidShow)}</button>
      <code hidden></code>
    </div>
  </div>`;
}

async function handleHwidClick(event) {
  const button = event.target.closest("button.hwid-show");
  if (!button || button.disabled) return;
  const code = button.parentElement.querySelector("code");
  const hide = () => {
    code.hidden = true;
    code.textContent = "";
    button.textContent = T.subHwidShow;
  };
  clearTimeout(button.hideTimer);
  if (!code.hidden) return hide();
  button.disabled = true;
  try {
    const response = await fetchWithTimeout("/api/routing.cgi?kind=subscription-hwid", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
    });
    const data = await parseResponseOrThrow(response);
    if (!data.hwid) throw new Error(T.subHwidError);
    if (!button.isConnected) return;
    code.textContent = data.hwid;
    code.hidden = false;
    button.textContent = T.subHwidHide;
    button.hideTimer = setTimeout(hide, 30000);
  } catch {
    showToast(T.subHwidError, { kind: "error" });
  } finally {
    button.disabled = false;
  }
}

function renderSubscriptionsList(profile) {
  if (!els.subscriptionsList) return;
  els.subscriptionsList.innerHTML = "";
  const subs = profile.subscriptions || [];
  if (subs.length === 0) {
    // Hide the empty hint entirely if user already has any keys in the
    // other section — keeps the UI quiet once setup is done.
    const hasAnyProxies = (profile.proxies || []).length > 0;
    if (hasAnyProxies) return;
    const li = document.createElement("li");
    li.className = "card-empty";
    li.textContent = T.noSubscriptions;
    els.subscriptionsList.appendChild(li);
    return;
  }
  for (const sub of subs) {
    const keysCount = (profile.proxies || []).filter((p) => p.source === sub.id).length;
    const li = document.createElement("li");
    li.className = "key-card";
    li.dataset.subId = sub.id;
    const errorBlock = sub.lastError
      ? `<div class="card-error">⚠ ${escapeHtml(sub.lastError)}</div>`
      : "";
    const isRevealed = revealedSubs.has(sub.id);
    const isBusy = refreshingSubs.has(sub.id);
    const urlDisplay = isRevealed ? sub.url : maskUrl(sub.url);
    li.innerHTML = `
      <div class="card-main">
        <div class="card-title">${escapeHtml(sub.name)}</div>
        <div class="card-meta">
          <span>${escapeHtml(pluralize(keysCount, "keysPluralForms"))}</span>
          <span>·</span>
          <span>${formatLastFetched(sub.lastFetched)}</span>
        </div>
        <div class="card-url${isRevealed ? " revealed" : ""}" title="${escapeHtml(isRevealed ? sub.url : T.subRevealHint)}">${escapeHtml(urlDisplay)}</div>
        <label class="subscription-auto-toggle">
          <input type="checkbox" data-act="toggle-auto-refresh" data-id="${sub.id}"${sub.autoRefresh ? " checked" : ""}>
          <span>${escapeHtml(T.subAutoRefresh)}</span>
        </label>
        <label class="subscription-auto-toggle">
          <input type="checkbox" data-act="toggle-auto-failover" data-id="${sub.id}"${sub.autoFailover ? " checked" : ""}${sub.autoRefresh ? "" : " disabled"}>
          <span>${escapeHtml(T.subAutoFailover)}</span>
        </label>
        ${subscriptionHwidControl(sub.id, sub.sendHwid === true, isBusy)}
        ${errorBlock}
      </div>
      <div class="card-actions">
        <button type="button" data-act="reveal-sub" data-id="${sub.id}" title="${escapeHtml(isRevealed ? (T.urlHideTitle || "Hide URL") : (T.urlShowTitle || "Show URL"))}">${isRevealed ? "🙈" : "👁"}</button>
        <button type="button" data-act="copy-sub" data-id="${sub.id}" title="${escapeHtml(T.urlCopyTitle || "Copy URL")}">📋</button>
        <button type="button" data-act="refresh-sub" data-id="${sub.id}"${isBusy ? " disabled" : ""}>${isBusy ? "⏳…" : escapeHtml(T.subRefreshBtn || "↻ Refresh")}</button>
        <button type="button" data-act="delete-sub" data-id="${sub.id}" class="danger">✕</button>
      </div>
    `;
    els.subscriptionsList.appendChild(li);
  }
}

// Tracks subs currently mid-refresh (used to disable the button and swap
// label to a spinner glyph) and subs whose full URL is temporarily revealed.
const refreshingSubs = new Set();
const revealedSubs = new Set();
const revealedTimers = new Map();

function toggleSubscriptionAutoRefresh(subId, enabled) {
  const profile = getActiveProfile();
  const sub = (profile?.subscriptions || []).find((item) => item.id === subId);
  if (!sub) return;
  sub.autoRefresh = !!enabled;
  if (!enabled) sub.autoFailover = false;
  sub.autoRefreshIntervalHours = 6;
  persistState();
  if (enabled) showToast(T.subAutoRefreshEnabled, { kind: "info", ttl: 5000 });
  renderSubscriptionsList(profile);
}

function toggleSubscriptionAutoFailover(subId, enabled) {
  const profile = getActiveProfile();
  const sub = (profile?.subscriptions || []).find((item) => item.id === subId);
  if (!sub) return;
  sub.autoFailover = !!enabled && sub.autoRefresh === true;
  persistState();
}

function toggleRevealSub(subId) {
  if (revealedSubs.has(subId)) {
    revealedSubs.delete(subId);
    const t = revealedTimers.get(subId);
    if (t) { clearTimeout(t); revealedTimers.delete(subId); }
  } else {
    revealedSubs.add(subId);
    // auto-hide after 10s so it doesn't stay open on shared screens
    const t = setTimeout(() => {
      revealedSubs.delete(subId);
      revealedTimers.delete(subId);
      const profile = getActiveProfile();
      if (profile) renderSubscriptionsList(profile);
    }, 10000);
    revealedTimers.set(subId, t);
  }
  const profile = getActiveProfile();
  if (profile) renderSubscriptionsList(profile);
}

async function copySubUrl(subId) {
  const profile = getActiveProfile();
  if (!profile) return;
  const sub = (profile.subscriptions || []).find((s) => s.id === subId);
  if (!sub) return;
  try {
    await navigator.clipboard.writeText(sub.url);
    showToast(formatMessage(T.subCopiedFmt, { name: sub.name }), { kind: "success", ttl: 2000 });
  } catch (err) {
    // Fallback for non-secure contexts: present in a prompt() so user can copy
    window.prompt(T.subCopyManual || "Copy URL manually:", sub.url);
  }
}

function renderManualKeysList(profile) {
  if (!els.manualKeysList) return;
  els.manualKeysList.innerHTML = "";
  const proxies = (profile.proxies || []).filter((p) => p.source === "manual");
  if (proxies.length === 0) {
    // Skip the empty hint if user already has a subscription with proxies.
    const hasSubProxies = (profile.proxies || []).some((p) => p.source !== "manual");
    const hasSubs = (profile.subscriptions || []).length > 0;
    if (hasSubProxies || hasSubs) return;
    const li = document.createElement("li");
    li.className = "card-empty";
    li.textContent = T.noManualKeys;
    els.manualKeysList.appendChild(li);
    return;
  }
  for (const p of proxies) {
    const li = document.createElement("li");
    li.className = "key-card";
    li.dataset.proxyId = p.id;
    li.innerHTML = `
      <div class="card-main">
        <div class="card-title">${escapeHtml(p.name)}</div>
        <div class="card-meta">
          <span class="card-badge">${escapeHtml(securityBadge(p.config))}</span>
          <span>${escapeHtml(p.config.address)}:${p.config.port}</span>
        </div>
      </div>
      <div class="card-actions">
        <button type="button" data-act="edit-proxy" data-id="${p.id}">${escapeHtml(T.keyEditBtn || "Edit")}</button>
        <button type="button" data-act="delete-proxy" data-id="${p.id}" class="danger">✕</button>
      </div>
    `;
    els.manualKeysList.appendChild(li);
  }
}

function renderActiveProxyList(profile) {
  renderMuxConfig(profile);
  if (!els.activeProxyList) return;
  els.activeProxyList.innerHTML = "";
  const proxies = profile.proxies || [];
  if (proxies.length === 0) {
    const li = document.createElement("li");
    li.className = "card-empty";
    li.textContent = T.subKeysNoneAddFirst || "Add at least one key first.";
    els.activeProxyList.appendChild(li);
    return;
  }
  const activeId = profile.activeProxyId;
  for (const p of proxies) {
    const sub = (profile.subscriptions || []).find((s) => s.id === p.source);
    const srcLabel = sub ? sub.name : (T.manualKeySrc || "manual");
    const li = document.createElement("li");
    li.className = "active-row" + (p.id === activeId ? " selected" : "");
    li.dataset.proxyId = p.id;
    li.innerHTML = `
      <input type="radio" name="activeProxy" value="${p.id}" ${p.id === activeId ? "checked" : ""} class="active-radio-input" ${canActivate(p.config) ? "" : "disabled"}>
      <div class="active-info">
        <div class="active-name">${escapeHtml(p.name)}${p.stale ? " · " + escapeHtml(T.staleActive) : ""}</div>
        <div class="active-meta">
          <span>${escapeHtml(srcLabel)}</span>
          <span>·</span>
          <span class="card-badge">${escapeHtml(securityBadge(p.config))}</span>
          <span>${escapeHtml(p.config.address)}:${p.config.port}</span>
        </div>
      </div>
    `;
    els.activeProxyList.appendChild(li);
  }
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

// Form open/close

// Snapshot of profile.proxyConfig taken when the manual-key form opens,
// so `closeManualKeyForm` can restore it on Cancel — otherwise the form
// treats `profile.proxyConfig` as its edit buffer and `bindProxyField`
// persists dirty state to localStorage on every keystroke.
let manualKeyFormSnapshot = null;

function openManualKeyForm(proxyId = null) {
  editingProxyId = proxyId;
  els.manualKeyFormTitle.textContent = proxyId ? (T.manualKeyFormTitleEdit || "Edit key") : (T.manualKeyFormTitleNew || "New key");
  els.manualKeyForm.hidden = false;
  els.subscriptionForm.hidden = true;

  const profile = getActiveProfile();
  if (!profile) return;

  manualKeyFormSnapshot = profile.proxyConfig ? { ...profile.proxyConfig } : null;

  if (proxyId) {
    const p = (profile.proxies || []).find((x) => x.id === proxyId);
    if (p) {
      profile.proxyConfig = { ...p.config };
      els.manualKeyName.value = p.name;
    }
  } else {
    profile.proxyConfig = createDefaultProxyConfig();
    els.manualKeyName.value = "";
    els.proxyImportUrl.value = "";
  }
  renderProxyConfig(profile);
}

function closeManualKeyForm() {
  editingProxyId = null;
  els.manualKeyForm.hidden = true;
  els.proxyImportUrl.value = "";
  // Restore the pre-edit snapshot so keystrokes into the form don't leak
  // into localStorage as a "committed" state after Cancel.
  const profile = getActiveProfile();
  if (profile && manualKeyFormSnapshot !== null) {
    profile.proxyConfig = manualKeyFormSnapshot;
    persistState();
  }
  manualKeyFormSnapshot = null;
}

function openSubscriptionForm() {
  els.subscriptionForm.hidden = false;
  els.manualKeyForm.hidden = true;
  els.newSubscriptionName.value = "";
  els.newSubscriptionUrl.value = "";
  els.newSubscriptionHwid.innerHTML = subscriptionHwidControl("", false);
  setSubscriptionFormStatus("info", "");
}

function closeSubscriptionForm() {
  els.subscriptionForm.hidden = true;
  els.newSubscriptionHwid.replaceChildren();
}

function setSubscriptionFormStatus(kind, message) {
  if (!els.subscriptionFormStatus) return;
  if (!message) {
    els.subscriptionFormStatus.hidden = true;
    els.subscriptionFormStatus.textContent = "";
    return;
  }
  els.subscriptionFormStatus.hidden = false;
  els.subscriptionFormStatus.className = `probe-status ${kind}`;
  els.subscriptionFormStatus.textContent = message;
}

// CRUD handlers

function saveManualKey() {
  const profile = getActiveProfile();
  if (!profile) return;
  const config = normalizeProxyConfig(profile.proxyConfig);
  const proto = (config.protocol || "vless").toLowerCase();
  if (!validTransport(config)) return setProbeStatus("error", "Invalid transport");
  const needsSecret = proto === "masque" ? !!config.authorization : proto === "hysteria2" ? !!config.password : !!config.uuid;
  const port = sanitizeProxyPort(config.port);
  if (!config.address || !needsSecret || !port) {
    const secretLabel = proto === "hysteria2" ? (T.fieldPassword || "password") : (T.fieldUUID || "UUID");
    const what = !config.address ? (T.fieldAddress || "address")
               : !needsSecret ? secretLabel
               : (T.fieldPortRange || "port (1..65535)");
    setProbeStatus("error", formatMessage(
      T.manualKeyMissingFmt || "Missing: {fields}. Fill the fields or paste a vless:// / vmess:// / hysteria2:// / masque:// URI.",
      { fields: what }
    ));
    return;
  }
  config.port = port;
  const name = els.manualKeyName.value.trim() || config.address;
  if (editingProxyId) {
    const existing = profile.proxies.find((p) => p.id === editingProxyId);
    if (existing) {
      existing.name = name;
      existing.config = config;
    }
  } else {
    profile.proxies.push({
      id: `proxy-${newId()}`,
      name,
      source: "manual",
      config
    });
    if (!profile.activeProxyId && canActivate(config)) {
      profile.activeProxyId = profile.proxies[profile.proxies.length - 1].id;
    }
  }
  // Save committed the buffer, so don't let closeManualKeyForm revert to
  // the pre-open snapshot.
  manualKeyFormSnapshot = null;
  closeManualKeyForm();
  persistState();
  renderProxiesPanel(profile);
}

function deleteProxy(proxyId) {
  const profile = getActiveProfile();
  if (!profile) return;
  if (!confirm(T.confirmDeleteKey)) return;
  profile.proxies = (profile.proxies || []).filter((p) => p.id !== proxyId);
  if (profile.activeProxyId === proxyId) {
    profile.activeProxyId = firstAvailable(profile.proxies);
  }
  persistState();
  renderProxiesPanel(profile);
}

function setActiveProxy(proxyId) {
  const profile = getActiveProfile();
  if (!profile) return;
  const proxy = (profile.proxies || []).find((p) => p.id === proxyId);
  if (!proxy || !canActivate(proxy.config)) return;
  profile.activeProxyId = proxyId;
  persistState();
  renderActiveProxyList(profile);
}

async function fetchSubscriptionViaBackend(url, sendHwid = false) {
  const res = await fetchWithTimeout("/api/routing.cgi?kind=subscription-fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, sendHwid: sendHwid === true })
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || `fetch failed (${res.status})`);
  return parseSubscriptionText(decodeSubscriptionBody(data.raw));
}

async function saveSubscription() {
  const profile = getActiveProfile();
  if (!profile) return;
  const name = els.newSubscriptionName.value.trim();
  const url = els.newSubscriptionUrl.value.trim();
  if (!url) {
    setSubscriptionFormStatus("error", T.subUrlEmpty);
    return;
  }
  if (!url.toLowerCase().startsWith("https://")) {
    setSubscriptionFormStatus("error", T.subUrlNeedHttps);
    return;
  }
  setSubscriptionFormStatus("info", T.subLoading || "Loading…");
  const hwidToggle = els.newSubscriptionHwid.querySelector("input");
  const sendHwid = hwidToggle.checked;
  hwidToggle.disabled = true;
  els.saveSubscriptionBtn.disabled = true;
  try {
    const result = await fetchSubscriptionViaBackend(url, sendHwid);
    // The fetch may take seconds. If the user switched the active profile
    // during that window, mutating the stale `profile` reference would
    // stash this subscription into the wrong profile — silently — because
    // persistState() writes the whole state and the current UI panel
    // belongs to a different profile. Bail cleanly.
    if (getActiveProfile() !== profile || !hwidToggle.isConnected || els.subscriptionForm.hidden) {
      setSubscriptionFormStatus("info", T.subCancelled || "cancelled — profile switched");
      return;
    }
    if (result.configs.length === 0) {
      setSubscriptionFormStatus("error", result.invalidIdentity ? T.invalidIdentity : T.subNoConfigs || "Subscription has no recognisable keys");
      return;
    }
    const subId = `sub-${newId()}`;
    const sub = {
      id: subId,
      name: name || (new URL(url).host),
      url,
      sendHwid,
      autoRefresh: false,
      autoFailover: false,
      autoRefreshIntervalHours: 6,
      lastFetched: Date.now(),
      lastError: null
    };
    profile.subscriptions = profile.subscriptions || [];
    profile.subscriptions.push(sub);
    profile.proxies = profile.proxies || [];
    for (const cfg of result.configs) {
      profile.proxies.push({
        id: `proxy-${newId()}`,
        name: cfg.name,
        source: subId,
        config: cfg
      });
    }
    if (!profile.activeProxyId && profile.proxies.length) {
      // .find could return undefined if all cfgs failed normalisation
      // — guard so .id doesn't crash the save.
      const first = profile.proxies.find((p) => p.source === subId && canActivate(p.config));
      if (first) profile.activeProxyId = first.id;
    }
    closeSubscriptionForm();
    persistState();
    renderProxiesPanel(profile);
    const errPart = result.errors.length
      ? formatMessage(T.subLoadedErrPart || ", errors: {n}", { n: result.errors.length })
      : "";
    const msg = formatMessage(T.subLoadedFmt || "Loaded {n} key(s){errPart}", { n: result.configs.length, errPart });
    setProbeStatus("success", msg);
  } catch (err) {
    setSubscriptionFormStatus("error", String(err.message || err).slice(0, 200));
  } finally {
    hwidToggle.disabled = false;
    els.saveSubscriptionBtn.disabled = false;
  }
}

async function refreshSubscription(subId) {
  const profile = getActiveProfile();
  if (!profile) return;
  const sub = (profile.subscriptions || []).find((s) => s.id === subId);
  if (!sub) return;
  if (refreshingSubs.has(subId)) return; // already running

  refreshingSubs.add(subId);
  renderSubscriptionsList(profile); // show spinner state
  const toast = showToast(formatMessage(T.subRefreshingFmt, { name: sub.name }), { kind: "progress" });

  try {
    const result = await fetchSubscriptionViaBackend(sub.url, sub.sendHwid);
    // If the sub was deleted OR the user switched profiles while we were
    // fetching, drop the result on the floor — otherwise we mutate an
    // orphan `sub` and, worse, add new proxies with `source: subId` that
    // point at a subscription that no longer exists. Those proxies can't
    // be deleted through the sub-delete flow ever again.
    const stillActive = getActiveProfile() === profile
      && (profile.subscriptions || []).some((s) => s.id === subId);
    if (!stillActive) {
      toast.update(`«${sub.name}»: ${T.subCancelled}`, "info");
      return;
    }
    // A parse error is not evidence that the provider removed a server.
    if (!result.configs.length || result.errors.length) {
      sub.lastError = result.invalidIdentity ? T.invalidIdentity :
        result.errors.length ? T.partialSubscription : T.subEmpty;
      persistState();
      renderProxiesPanel(profile);
      toast.update(`«${sub.name}»: ${sub.lastError}`, "error");
      return;
    }

    const { added, kept, removed, activeRemoved } = mergeSubscription(profile, subId, result.configs, () => "proxy-" + newId());
    const activeLostMessage = activeRemoved ? " · " + T.staleActive : "";
    sub.lastFetched = Date.now();
    sub.lastRefreshStats = { added, kept, removed };
    sub.lastError = activeRemoved ? T.staleActive : null;
    persistState();
    renderProxiesPanel(profile);

    const parts = [];
    if (added) parts.push(formatMessage(T.subRefreshAddedFmt || "+{n} new", { n: added }));
    if (kept) parts.push(formatMessage(T.subRefreshKeptFmt || "~{n} unchanged", { n: kept }));
    if (removed) parts.push(formatMessage(T.subRefreshRemovedFmt || "−{n} removed", { n: removed }));
    const summary = parts.length ? parts.join(", ") : (T.subRefreshNoChanges || "no changes");
    toast.update(`«${sub.name}»: ${summary}${activeLostMessage}`, activeRemoved ? "info" : "success");
  } catch (err) {
    sub.lastError = String(err.message || err).slice(0, 200);
    persistState();
    // The user may have switched profiles while our fetch was in flight.
    // If they did, the profile panel currently on screen belongs to a
    // different profile — rendering profile A's subs into it would visibly
    // corrupt profile B's UI until the next re-render. Toast still fires
    // because the user asked for this action and should see the outcome.
    if (getActiveProfile() === profile) renderProxiesPanel(profile);
    toast.update(`«${sub.name}»: ${sub.lastError}`, "error");
  } finally {
    refreshingSubs.delete(subId);
    if (getActiveProfile() === profile) renderSubscriptionsList(profile);
  }
}

function deleteSubscription(subId) {
  const profile = getActiveProfile();
  if (!profile) return;
  const sub = (profile.subscriptions || []).find((s) => s.id === subId);
  if (!sub) return;
  if (!confirm(formatMessage(T.confirmDeleteSubFmt, { name: sub.name }))) return;
  profile.subscriptions = profile.subscriptions.filter((s) => s.id !== subId);
  profile.proxies = (profile.proxies || []).filter((p) => p.source !== subId);
  if (profile.activeProxyId && !profile.proxies.some((p) => p.id === profile.activeProxyId)) {
    profile.activeProxyId = firstAvailable(profile.proxies);
  }
  revealedSubs.delete(subId);
  const revealTimer = revealedTimers.get(subId);
  if (revealTimer) { clearTimeout(revealTimer); revealedTimers.delete(subId); }
  persistState();
  renderProxiesPanel(profile);
}

// Only the compatibility path needs a mixed inbound on loopback.
const SINGBOX_XRAY_RELAY_PORT = 61225;
const SINGBOX_QUIC_TPROXY_PORT = 61222;

// Ask once per apply/probe. Do not start a second Xray parser on every health poll.
async function prepareProxyDocuments(profile) {
  const config = getActiveProxyConfig(profile);
  let supported = false;
  if (config.protocol === "hysteria2" && !config.insecure) {
    const response = await fetchWithTimeout("./api/routing.cgi?kind=hy2-support", { cache: "no-store" });
    supported = (await parseResponseOrThrow(response)).supported === true;
  }
  return buildProxyDocuments(profile, supported);
}

// The browser and the failover worker must select the same path for both files.
function buildProxyDocuments(profile, supported) {
  const config = getActiveProxyConfig(profile);
  const nativeHy2 = supported && config.protocol === "hysteria2" && !config.insecure
    && (!config.obfs || config.obfs === "salamander");
  return {
    outbounds: buildOutboundsDocument(profile, nativeHy2),
    singbox: buildSingboxDocument(profile, nativeHy2)
  };
}

function hy2PinHex(value) {
  const pin = String(value).trim();
  if (/^(?:[a-f0-9]{2}:){31}[a-f0-9]{2}$|^[a-f0-9]{64}$/i.test(pin)) {
    return pin.replace(/:/g, "").toLowerCase();
  }
  if (!/^[a-zA-Z0-9+/_-]{43}=?$/.test(pin)) throw new Error("Invalid Hy2 pinSHA256");
  const raw = atob(pin.replace(/-/g, "+").replace(/_/g, "/"));
  if (raw.length !== 32) throw new Error("Invalid Hy2 pinSHA256");
  return Array.from(raw, ch => ch.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

function buildHysteriaOutbound(config) {
  const tlsSettings = {
    serverName: config.serverName || config.address,
    alpn: config.alpn?.length ? config.alpn : ["h3"]
  };
  if (config.pinSHA256) tlsSettings.pinnedPeerCertSha256 = hy2PinHex(config.pinSHA256);
  const streamSettings = {
    network: "hysteria", security: "tls", tlsSettings,
    hysteriaSettings: { version: 2, auth: config.password }
  };
  if (config.obfs === "salamander") {
    if (!config.obfsPassword) throw new Error("Missing Salamander password");
    streamSettings.finalmask = { udp: [{ type: "salamander", settings: { password: config.obfsPassword } }] };
  }
  return {
    tag: "vless-reality", protocol: "hysteria",
    settings: { address: config.address, port: Number(config.port), version: 2 },
    streamSettings
  };
}

function buildOutboundsDocument(profile, nativeHy2 = false) {
  const config = getActiveProxyConfig(profile);
  const protocol = (config.protocol || "vless").toLowerCase();

  if (!validTransport(config)) throw new Error("Invalid transport profile");
  if (protocol === "masque") {
    const masqueSettings = { headers: { Authorization: config.authorization } };
    if (config.path) masqueSettings.path = config.path;
    if (config.host) masqueSettings.host = config.host;
    return { outbounds: [{
      tag: "vless-reality", protocol, settings: { address: config.address, port: config.port },
      streamSettings: {
        network: "masque", security: "tls",
        tlsSettings: { serverName: config.serverName, alpn: config.alpn, ...(config.fingerprint ? { fingerprint: config.fingerprint } : {}) }, masqueSettings
      }
    }, { protocol: "freedom", tag: "direct" }] };
  }

  if (nativeHy2) {
    return { outbounds: [buildHysteriaOutbound(config), { protocol: "freedom", tag: "direct" }] };
  }
  // Old cores and profiles requiring insecure TLS keep the sing-box bridge.
  if (protocol === "hysteria2") {
    return {
      outbounds: [
        {
          tag: "vless-reality",
          protocol: "socks",
          settings: {
            servers: [
              { address: "127.0.0.1", port: SINGBOX_XRAY_RELAY_PORT }
            ]
          }
        },
        { protocol: "freedom", tag: "direct" }
      ]
    };
  }

  // user block differs by protocol; xray keeps the outbound tag "vless-reality"
  // for compatibility with existing routing.json rules even when we ship vmess.
  const userBlock = protocol === "vmess"
    ? { id: config.uuid, alterId: Number(config.alterId) || 0, security: "auto", level: 0 }
    : { id: config.uuid, encryption: "none", flow: config.flow || "", level: 0 };

  return {
    outbounds: [
      {
        tag: "vless-reality",
        protocol,
        settings: {
          vnext: [
            {
              address: config.address,
              port: Number(config.port),
              users: [userBlock]
            }
          ]
        },
        streamSettings: buildStreamSettings(config),
        mux: buildMuxObject(profile.muxConfig)
      },
      {
        protocol: "freedom",
        tag: "direct"
      }
    ]
  };
}

// Native Hy2 uses the same UDP relay into Xray as VLESS and VMess.
function buildSingboxDocument(profile, nativeHy2 = false) {
  const config = getActiveProxyConfig(profile);
  const protocol = (config.protocol || "vless").toLowerCase();

  const base = {
    log: { level: "warn", timestamp: true },
    inbounds: [
      {
        type: "tproxy",
        tag: "xkeen-udp-tproxy",
        listen: "0.0.0.0",
        listen_port: 61221,
        network: "udp"
      },
      {
        type: "tproxy",
        tag: "xkeen-quic-tproxy",
        listen: "0.0.0.0",
        listen_port: SINGBOX_QUIC_TPROXY_PORT,
        network: "udp"
      }
    ],
    outbounds: [],
    route: {
      rules: [{ ip_is_private: true, outbound: "direct" }],
      final: "proxy"
    }
  };

  if (protocol === "hysteria2" && !nativeHy2) {
    base.inbounds.push({
      type: "mixed",
      tag: "xray-relay",
      listen: "127.0.0.1",
      listen_port: SINGBOX_XRAY_RELAY_PORT
    });
    const hy2 = {
      type: "hysteria2",
      tag: "proxy",
      server: config.address,
      server_port: Number(config.port),
      password: config.password || "",
      tls: {
        enabled: true,
        server_name: config.serverName || config.address,
        insecure: !!config.insecure
      }
    };
    if (Array.isArray(config.alpn) && config.alpn.length) {
      hy2.tls.alpn = config.alpn.slice();
    }
    if (config.obfs) {
      hy2.obfs = { type: config.obfs, password: config.obfsPassword || "" };
    }
    if (config.pinSHA256) {
      hy2.tls.certificate_pin_sha256 = [config.pinSHA256];
    }
    base.outbounds.push(hy2);
  } else {
    // Default: relay UDP into xray's shadowsocks listener so it can tunnel
    // via the active VLESS/VMess outbound (same path that worked for months).
    // Xray 25.x+ rejects the legacy "none" cipher, so the loopback relay uses
    // a real AEAD cipher with a fixed password; it must match 02_relay.json.
    base.outbounds.push({
      type: "shadowsocks",
      tag: "proxy",
      server: "127.0.0.1",
      server_port: 62640,
      method: "aes-128-gcm",
      password: "antigoblin-relay"
    });
  }

  base.outbounds.push({ type: "direct", tag: "direct" });
  return base;
}

function extractProxyConfig(doc) {
  const outbound = (doc?.outbounds || []).find((item) => item.tag === "vless-reality");
  if (!outbound) return null;
  const config = parseXraySubscriptionOutbound(outbound);
  return config && validTransport(config) ? config : null;
}

function extractMuxConfig(doc) {
  const outbound = (doc?.outbounds || []).find((item) => item.tag === "vless-reality");
  if (!outbound) return null;
  if (outbound.protocol === "masque" || outbound.protocol === "hysteria") return null;
  return normalizeMuxConfig(outbound.mux || {});
}

function createDefaultProxyConfig() {
  return {
    protocol: "vless",
    address: "",
    port: "",
    uuid: "",
    flow: "xtls-rprx-vision",
    network: "tcp",
    security: "reality",
    serverName: "",
    fingerprint: "random",
    publicKey: "",
    shortId: "",
    spiderX: "/",
    alpn: [],
    path: "",
    host: "",
    alterId: 0,
    // gRPC-specific
    serviceName: "",
    mode: "",       // gRPC: "multi"|"gun"|"guna"  /  XHTTP: "auto"|"packet-up"|"stream-up"|"stream-one"
    authority: "",  // gRPC :authority pseudo-header
    // XHTTP-specific. xhttpExtra carries the full provider-supplied JSON
    // (scMaxEachPostBytes, scMaxConcurrentPosts, scMinPostsIntervalMs,
    // xPaddingBytes, noGRPCHeader, etc). xPaddingBytes stays as a top-level
    // shortcut so older keys still work, but the full extra wins when set.
    xPaddingBytes: "",
    xhttpExtra: null,
    // Hysteria2 (QUIC over UDP)
    password: "",         // auth secret (vless/vmess use uuid, hy2 uses password)
    obfs: "",             // "salamander" or empty
    obfsPassword: "",
    insecure: false,      // skip TLS cert verify
    pinSHA256: ""         // pinned cert fingerprint
  };
}

function createDefaultMuxConfig() {
  return {
    mode: "off",
    tcpConcurrency: 8,
    xudpConcurrency: 8,
    xudpProxyUDP443: "reject"
  };
}

// True if muxConfig matches the shipped default — safe to overwrite from
// remote apply. Used by hydrateProxyConfigFromRemote to avoid clobbering
// user-tuned Mux/XUDP choices.
function isMuxConfigEmpty(config) {
  if (!config || typeof config !== "object") return true;
  const d = createDefaultMuxConfig();
  return (config.mode || "off") === d.mode
    && (config.tcpConcurrency == null || config.tcpConcurrency === d.tcpConcurrency)
    && (config.xudpConcurrency == null || config.xudpConcurrency === d.xudpConcurrency)
    && (config.xudpProxyUDP443 || d.xudpProxyUDP443) === d.xudpProxyUDP443;
}

function normalizeProxyConfig(config) {
  return {
    ...createDefaultProxyConfig(),
    ...(config || {})
  };
}

if (typeof globalThis.atob !== "function") {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  globalThis.atob = function (input) {
    const value = String(input || "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    let bits = 0, bitCount = 0, output = "";
    for (const char of value.replace(/=+$/, "")) {
      const index = alphabet.indexOf(char);
      if (index < 0) throw new Error("invalid base64");
      bits = (bits << 6) | index;
      bitCount += 6;
      if (bitCount >= 8) {
        bitCount -= 8;
        output += String.fromCharCode((bits >> bitCount) & 255);
      }
    }
    return output;
  };
}

// Shared by the browser and QuickJS. Never log a legacy key (contains credentials).
function transportKey(c, legacy = false) {
  const protocol = c.protocol || "vless";
  if (!legacy && c.rimeId) return JSON.stringify([protocol, c.rimeId]);
  const d = c.xhttpExtra?.downloadSettings;
  return JSON.stringify([protocol, c.address, Number(c.port), c.uuid || c.password || c.authorization,
    c.network || "tcp", c.security || "none", c.alpn || [], c.mode || "", c.path || "",
    c.host || "", c.serverName || "", c.network === "grpc" ? (c.serviceName || "") : "",
    c.authority || "", c.flow || "",
    d && [d.address, d.port, d.network, d.security, d.tlsSettings?.serverName,
      d.tlsSettings?.alpn, d.xhttpSettings?.mode || "", d.xhttpSettings?.host || "",
      d.xhttpSettings?.path || ""]]);
}

function mergeSubscription(profile, source, configs, makeId) {
  const all = profile.proxies || [];
  const old = all.filter(p => p.source === source);
  const ids = new Set(all.map(p => p.id));
  const available = new Map();
  for (const p of old) {
    const key = transportKey(p.config);
    if (!available.has(key) || p.id === profile.activeProxyId) available.set(key, p);
  }
  const counts = new Map();
  for (const config of configs) {
    const key = transportKey(config, true);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const used = new Set();
  let added = 0;
  const next = configs.map(config => {
    const key = transportKey(config);
    let match = available.get(key);
    if (!match && config.rimeId) {
      // Upgrade legacy entries only if the exact transport matches uniquely.
      const prior = transportKey(config, true);
      if (counts.get(prior) === 1) match = available.get(prior);
    }
    if (match) used.add(match.id);
    else {
      const base = makeId(key);
      let id = base, suffix = 0;
      while (ids.has(id)) id = base + "-" + (++suffix);
      ids.add(id);
      match = { id, source };
      added++;
    }
    return { ...match, name: config.name, config, stale: false };
  });
  const missing = old.filter(p => !used.has(p.id));
  const active = missing.find(p => p.id === profile.activeProxyId);
  if (active) next.push({ ...active, stale: true });
  profile.proxies = [...all.filter(p => p.source !== source), ...next];
  return { added, kept: used.size, removed: missing.length - Number(!!active), activeRemoved: !!active };
}

function validEndpoint(host, port) {
  return typeof host === "string" && /^(?:[a-z0-9_.-]+|[a-f0-9]*:[a-f0-9:.]+)$/i.test(host)
    && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function validTransport(c) {
  if (c.rimeId !== undefined && (typeof c.rimeId !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(c.rimeId))) return false;
  const single = list => Array.isArray(list) && list.length === 1 && ["h2", "h3"].includes(list[0]);
  const record = obj => obj && typeof obj === "object" && !Array.isArray(obj);
  const only = (obj, names) => record(obj) && Object.keys(obj).every(k => names.includes(k));
  const clean = str => str === undefined || (typeof str === "string" && !/[\x00-\x1f\x7f]/.test(str));
  if (c.protocol === "masque") {
    if (!clean(c.fingerprint) || c.security !== "tls" || c.network !== "masque" || !single(c.alpn)
        || !validEndpoint(c.address, c.port) || !validEndpoint(c.serverName, c.port)
        || !clean(c.path) || !clean(c.host) || (c.path && !c.path.startsWith("/"))
        || !/^Basic [A-Za-z0-9+/]+={0,2}$/.test(c.authorization || "")) return false;
    try {
      const encoded = c.authorization.slice(6);
      if (encoded.length % 4) return false;
      const auth = decodeURIComponent(Array.from(atob(encoded), ch => "%" + ch.charCodeAt(0).toString(16).padStart(2, "0")).join(""));
      return /^[^:\x00-\x1f]+:[^\x00-\x1f]+$/.test(auth);
    } catch { return false; }
  }
  if (c.network !== "xhttp") return true;
  if (c.rimeId && (!c.uuid || c.flow || c.protocol !== "vless")) return false;
  if (!validEndpoint(c.address, c.port) || !clean(c.path) || !clean(c.host)
      || !["", "auto", "packet-up", "stream-up", "stream-one"].includes(c.mode || "")) return false;
  if (c.rimeId && (c.security !== "tls" || !single(c.alpn) || !validEndpoint(c.serverName, c.port)
      || !["packet-up", "stream-up"].includes(c.mode) || (c.alpn[0] === "h3" && c.mode !== "packet-up"))) return false;
  if (c.xhttpExtra == null) return true;
  if (!record(c.xhttpExtra)) return false;
  if (Object.keys(c.xhttpExtra).some(k => k.toLowerCase() === "downloadsettings" && k !== "downloadSettings")) return false;
  if (!("downloadSettings" in c.xhttpExtra)) return true;
  const d = c.xhttpExtra.downloadSettings;
  // Restrict nested streams to TLS/XHTTP. No local files, socket overrides or recursion.
  return only(d, ["address", "port", "network", "security", "tlsSettings", "xhttpSettings"])
    && validEndpoint(d.address, d.port) && d.network === "xhttp" && d.security === "tls"
    && c.security === "tls" && single(c.alpn) && c.mode !== "stream-one"
    && only(d.tlsSettings, ["serverName", "alpn", "fingerprint", "allowInsecure"])
    && !d.tlsSettings.allowInsecure && validEndpoint(d.tlsSettings.serverName, d.port)
    && single(d.tlsSettings.alpn) && clean(d.tlsSettings.fingerprint)
    && (!c.rimeId || d.tlsSettings.alpn[0] !== c.alpn[0])
    && only(d.xhttpSettings, ["path", "host", "mode", "xPaddingBytes"])
    && clean(d.xhttpSettings.path) && clean(d.xhttpSettings.host)
    && ["", "auto", "packet-up", "stream-up"].includes(d.xhttpSettings.mode || "");
}

function parseMasqueUri(uri) {
  const error = { ok: false, error: "Invalid MASQUE TLS / Basic profile" };
  try {
    const match = /^masque:\/\/(\[[a-f0-9:.]+\]|[a-z0-9_.-]+):(\d+)\/?\?([^#]+)(?:#(.*))?$/i.exec(uri);
    if (!match) return error;
    const params = Object.create(null);
    for (const pair of match[3].split("&")) {
      const eq = pair.indexOf("=");
      const key = pair.slice(0, eq);
      if (eq < 1 || key in params) return error;
      params[key] = decodeURIComponent(pair.slice(eq + 1));
    }
    const headers = JSON.parse(params.headers);
    if (["warp", "privatekey", "publickey", "user", "pass"].some(k => k in params)) return error;
    if (Object.keys(headers).length !== 1 || typeof headers.Authorization !== "string") return error;
    const address = match[1].replace(/^\[|\]$/g, "");
    const config = normalizeProxyConfig({
      protocol: "masque", network: "masque", security: params.security || "", flow: "",
      address, port: Number(match[2]), serverName: params.sni || address, alpn: [params.alpn],
      authorization: headers.Authorization, host: params.host || "", path: params.path || "",
      fingerprint: params.fp || "", rimeId: params.rimeId, name: decodeURIComponent(match[4] || "") || address
    });
    return validTransport(config) ? { ok: true, config } : error;
  } catch { return error; }
}

// Parse a single vless:// URI per the standard URL shape
// vless://UUID@HOST:PORT?param=value&...#friendly-name
// Returns { ok: true, config } or { ok: false, error }
function parseVlessUri(uri) {
  if (typeof uri !== "string") return { ok: false, error: "not a string" };
  const trimmed = uri.trim();
  if (!/^vless:\/\//i.test(trimmed)) return { ok: false, error: "not vless://" };

  let body = trimmed.slice("vless://".length);
  let name = "";
  const hashIdx = body.indexOf("#");
  if (hashIdx >= 0) {
    try { name = decodeURIComponent(body.slice(hashIdx + 1)); }
    catch { name = body.slice(hashIdx + 1); }
    body = body.slice(0, hashIdx);
  }

  let queryStr = "";
  const queryIdx = body.indexOf("?");
  if (queryIdx >= 0) {
    queryStr = body.slice(queryIdx + 1);
    body = body.slice(0, queryIdx);
  }

  const atIdx = body.indexOf("@");
  if (atIdx < 0) return { ok: false, error: "missing @ in vless URI" };
  let uuid = body.slice(0, atIdx);
  // Some providers URL-encode `%` and other special chars in the user-info
  // portion. Symmetric with the hy2 parser below, which already decodes.
  try { uuid = decodeURIComponent(uuid); } catch { /* leave raw */ }
  // An optional root path belongs to the URI, not the numeric port.
  const hostPort = body.slice(atIdx + 1).replace(/\/$/, "");
  if (hostPort.includes("/")) return { ok: false, error: "unexpected URI path" };
  if (!uuid || !hostPort) return { ok: false, error: "empty uuid or host" };

  // rightmost colon — handles IPv6 in brackets
  const colonIdx = hostPort.lastIndexOf(":");
  if (colonIdx < 0) return { ok: false, error: "missing port" };
  const host = hostPort.slice(0, colonIdx).replace(/^\[|\]$/g, "");
  const port = /^\d+$/.test(hostPort.slice(colonIdx + 1)) ? Number(hostPort.slice(colonIdx + 1)) : NaN;
  if (!host || !Number.isFinite(port) || port < 1 || port > 65535) {
    return { ok: false, error: "invalid host or port" };
  }

  const params = Object.create(null);
  for (const pair of queryStr.split("&")) {
    if (!pair) continue;
    const eqIdx = pair.indexOf("=");
    const key = eqIdx < 0 ? pair : pair.slice(0, eqIdx);
    if (key === "rimeId" && key in params) return { ok: false, error: "Duplicate rimeId" };
    const val = eqIdx < 0 ? "" : pair.slice(eqIdx + 1);
    // application/x-www-form-urlencoded: `+` decodes to a space.
    // decodeURIComponent keeps `+` literal, so subscription providers that
    // pack JSON into extra=... (which has spaces) end up with invalid JSON.
    const decoded = val.replace(/\+/g, " ");
    try { params[key] = decodeURIComponent(decoded); }
    catch { params[key] = decoded; }
  }

  const security = (params.security || "").toLowerCase() || "none";
  const network = (params.type || "tcp").toLowerCase();
  const alpn = params.alpn
    ? params.alpn.split(",").map(s => s.trim()).filter(Boolean)
    : [];

  let xhttpExtra = null;
  if (network === "xhttp" && params.extra !== undefined) {
    try { xhttpExtra = JSON.parse(params.extra); } catch { /* invalid */ }
    if (!xhttpExtra) return { ok: false, error: "Invalid XHTTP extra" };
  }
  const config = {
    protocol: "vless", rimeId: params.rimeId,
    name: name || `${host}:${port}`,
    address: host,
    port,
    uuid,
    flow: params.flow || "",
    network,
    security,
    serverName: params.sni || params.serverName || "",
    fingerprint: params.fp || "",
    publicKey: params.pbk || "",
    shortId: params.sid || "",
    spiderX: params.spx || "/",
    alpn,
    path: params.path || "",
    host: params.host || "",
    alterId: 0,
    // gRPC: prefer explicit serviceName=, fall back to path= which some
    // providers reuse for the gRPC service name.
    serviceName: params.serviceName || params.path || "",
    mode: params.mode || "",
    authority: params.authority || "",
    // XHTTP padding shortcut. Providers expose either
    //   1) `xPaddingBytes=100-1000` directly, or
    //   2) `extra={"xPaddingBytes":"100-1000",...}` JSON-encoded.
    xPaddingBytes: params.xPaddingBytes || xhttpExtra?.xPaddingBytes || "",
    xhttpExtra
  };
  return validTransport(config) ? { ok: true, config } : { ok: false, error: "Invalid transport or rimeId" };
}

// Parse vmess:// — payload is base64-encoded JSON
function parseVmessUri(uri) {
  if (typeof uri !== "string") return { ok: false, error: "not a string" };
  const trimmed = uri.trim();
  if (!/^vmess:\/\//i.test(trimmed)) return { ok: false, error: "not vmess://" };

  const payload = trimmed.slice("vmess://".length);
  let json;
  try {
    let b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const decoded = atob(b64);
    json = JSON.parse(decoded);
  } catch (err) {
    return { ok: false, error: `vmess decode failed` };
  }

  const port = parseInt(json.port, 10);
  if (!json.add || !Number.isFinite(port) || port < 1 || port > 65535) {
    return { ok: false, error: "vmess missing add or port out of range" };
  }

  // vmess "tls" field: "tls" | "reality" | "" | "none"
  const tlsRaw = String(json.tls || "").toLowerCase();
  const security = tlsRaw === "tls" ? "tls" : tlsRaw === "reality" ? "reality" : "none";
  const network = String(json.net || "tcp").toLowerCase();
  const alpn = json.alpn
    ? String(json.alpn).split(",").map(s => s.trim()).filter(Boolean)
    : [];

  return {
    ok: true,
    config: {
      protocol: "vmess",
      name: json.ps || `${json.add}:${port}`,
      address: json.add,
      port,
      uuid: json.id || "",
      flow: "",
      network,
      security,
      serverName: json.sni || "",
      fingerprint: json.fp || "",
      publicKey: "",
      shortId: "",
      spiderX: "/",
      alpn,
      path: json.path || "",
      host: json.host || "",
      alterId: parseInt(json.aid, 10) || 0,
      // gRPC: vmess legacy reuses `path` as the gRPC service name.
      // `type` carries the mode for grpc (multi/gun).
      serviceName: network === "grpc" ? (json.path || "") : "",
      mode: network === "grpc" ? (json.type || "") : "",
      authority: ""
    }
  };
}

// Parse a hysteria2:// or hy2:// URI.
// Format: hysteria2://password@host:port?sni=...&obfs=salamander&obfs-password=...
//                                          &insecure=0|1&pinSHA256=...&alpn=h3#name
// Phase A only parses + displays; activation is gated separately.
function parseHysteria2Uri(uri) {
  if (typeof uri !== "string") return { ok: false, error: "not a string" };
  const trimmed = uri.trim();
  if (!/^(hysteria2|hy2):\/\//i.test(trimmed)) return { ok: false, error: "not hysteria2://" };

  let body = trimmed.replace(/^(hysteria2|hy2):\/\//i, "");
  let name = "";
  const hashIdx = body.indexOf("#");
  if (hashIdx >= 0) {
    try { name = decodeURIComponent(body.slice(hashIdx + 1)); }
    catch { name = body.slice(hashIdx + 1); }
    body = body.slice(0, hashIdx);
  }

  let queryStr = "";
  const queryIdx = body.indexOf("?");
  if (queryIdx >= 0) {
    queryStr = body.slice(queryIdx + 1);
    body = body.slice(0, queryIdx);
  }

  const atIdx = body.indexOf("@");
  if (atIdx < 0) return { ok: false, error: "missing @ in hysteria2 URI" };
  let password = body.slice(0, atIdx);
  try { password = decodeURIComponent(password); } catch { /* keep raw */ }
  // An optional root path belongs to the URI, not the numeric port.
  const hostPort = body.slice(atIdx + 1).replace(/\/$/, "");
  if (hostPort.includes("/")) return { ok: false, error: "unexpected URI path" };
  if (!password || !hostPort) return { ok: false, error: "empty password or host" };

  const colonIdx = hostPort.lastIndexOf(":");
  if (colonIdx < 0) return { ok: false, error: "missing port" };
  const host = hostPort.slice(0, colonIdx).replace(/^\[|\]$/g, "");
  const port = /^\d+$/.test(hostPort.slice(colonIdx + 1)) ? Number(hostPort.slice(colonIdx + 1)) : NaN;
  if (!host || !Number.isFinite(port) || port < 1 || port > 65535) {
    return { ok: false, error: "invalid host or port" };
  }

  const params = Object.create(null);
  for (const pair of queryStr.split("&")) {
    if (!pair) continue;
    const eqIdx = pair.indexOf("=");
    const key = eqIdx < 0 ? pair : pair.slice(0, eqIdx);
    if (key === "rimeId" && key in params) return { ok: false, error: "Duplicate rimeId" };
    const val = eqIdx < 0 ? "" : pair.slice(eqIdx + 1);
    try { params[key] = decodeURIComponent(val); }
    catch { params[key] = val; }
  }

  if (!validTransport({ rimeId: params.rimeId })) return { ok: false, error: "Invalid rimeId" };
  const alpn = params.alpn
    ? params.alpn.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  return {
    ok: true,
    config: {
      protocol: "hysteria2", rimeId: params.rimeId,
      name: name || `${host}:${port}`,
      address: host,
      port,
      uuid: "",                   // hy2 uses password, not uuid
      password,
      flow: "",
      network: "udp",             // QUIC over UDP
      security: "tls",            // always TLS
      serverName: params.sni || params.serverName || host,
      fingerprint: params.fp || "",
      publicKey: "",
      shortId: "",
      spiderX: "/",
      alpn: alpn.length ? alpn : ["h3"],
      path: "",
      host: "",
      alterId: 0,
      serviceName: "",
      mode: "",
      authority: "",
      xPaddingBytes: "",
      // Hysteria2-specific
      obfs: params.obfs || "",
      obfsPassword: params["obfs-password"] || params.obfsPassword || "",
      insecure: params.insecure === "1" || params.insecure === "true",
      pinSHA256: params.pinSHA256 || params["pin-sha256"] || ""
    }
  };
}

function parseSubscriptionUri(value) {
  const trimmed = String(value || "").trim();
  if (/^masque:\/\//i.test(trimmed)) return parseMasqueUri(trimmed);
  if (/^vless:\/\//i.test(trimmed)) return parseVlessUri(trimmed);
  if (/^vmess:\/\//i.test(trimmed)) return parseVmessUri(trimmed);
  if (/^(hysteria2|hy2):\/\//i.test(trimmed)) return parseHysteria2Uri(trimmed);
  return null;
}

function parseSingboxSubscriptionOutbound(outbound) {
  if (!outbound || typeof outbound !== "object") return null;
  const protocol = String(outbound.type || "").toLowerCase();
  if (!["vless", "vmess", "hysteria2", "hy2"].includes(protocol)) return null;
  const address = String(outbound.server || "").trim();
  const port = Number(outbound.server_port);
  if (!address || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  const tls = outbound.tls && typeof outbound.tls === "object" ? outbound.tls : {};
  const reality = tls.reality && typeof tls.reality === "object" ? tls.reality : {};
  const transport = outbound.transport && typeof outbound.transport === "object" ? outbound.transport : {};
  if (protocol === "hysteria2" || protocol === "hy2") {
    const password = String(outbound.password || "");
    if (!password) return null;
    const obfs = outbound.obfs && typeof outbound.obfs === "object" ? outbound.obfs : {};
    return normalizeProxyConfig({
      protocol: "hysteria2",
      name: outbound.tag || `${address}:${port}`,
      address, port, password,
      uuid: "", flow: "", network: "udp", security: "tls",
      serverName: tls.server_name || address,
      alpn: Array.isArray(tls.alpn) ? tls.alpn : ["h3"],
      insecure: !!tls.insecure,
      obfs: obfs.type || "",
      obfsPassword: obfs.password || ""
    });
  }

  const uuid = String(outbound.uuid || "");
  if (!uuid) return null;
  return normalizeProxyConfig({
    protocol,
    name: outbound.tag || `${address}:${port}`,
    address, port, uuid,
    alterId: Number(outbound.alter_id) || 0,
    flow: outbound.flow || "",
    network: transport.type || "tcp",
    security: reality.enabled ? "reality" : (tls.enabled ? "tls" : "none"),
    serverName: tls.server_name || "",
    fingerprint: tls.utls?.fingerprint || "",
    publicKey: reality.public_key || "",
    shortId: Array.isArray(reality.short_id) ? (reality.short_id[0] || "") : (reality.short_id || ""),
    path: transport.path || "",
    host: transport.headers?.Host || transport.headers?.host || "",
    serviceName: transport.service_name || ""
  });
}

function parseXraySubscriptionOutbound(outbound) {
  if (!outbound || typeof outbound !== "object") return null;
  const protocol = String(outbound.protocol || "").toLowerCase();
  if (protocol === "hysteria") {
    const { address, port, version } = outbound.settings || {};
    const stream = outbound.streamSettings || {};
    const tls = stream.tlsSettings || {};
    const hy = stream.hysteriaSettings || {};
    const masks = stream.finalmask?.udp || [];
    if (version !== 2 || hy.version !== 2 || !validEndpoint(address, port)
        || stream.network !== "hysteria" || stream.security !== "tls" || tls.allowInsecure
        || typeof hy.auth !== "string" || !hy.auth || !Array.isArray(masks) || masks.length > 1
        || (masks.length && (masks[0]?.type !== "salamander" || !masks[0].settings?.password))) return null;
    return normalizeProxyConfig({
      protocol: "hysteria2", name: outbound.tag || address, address, port, password: hy.auth,
      flow: "", network: "udp", security: "tls", serverName: tls.serverName || address,
      alpn: Array.isArray(tls.alpn) ? tls.alpn : ["h3"], pinSHA256: tls.pinnedPeerCertSha256 || "",
      obfs: masks[0]?.type || "", obfsPassword: masks[0]?.settings.password || ""
    });
  }
  if (protocol === "masque") {
    const stream = outbound.streamSettings || {};
    const m = stream.masqueSettings || {};
    const tls = stream.tlsSettings || {};
    if (m.warp || tls.allowInsecure) return null;
    const config = normalizeProxyConfig({
      protocol, name: outbound.tag || outbound.settings?.address, flow: "", fingerprint: tls.fingerprint || "",
      network: stream.network || "", security: stream.security || "", address: outbound.settings?.address,
      port: outbound.settings?.port, serverName: tls.serverName, alpn: tls.alpn,
      authorization: m.headers?.Authorization, path: m.path || "", host: m.host || ""
    });
    return validTransport(config) ? config : null;
  }
  if (!["vless", "vmess"].includes(protocol)) return null;
  const server = outbound.settings?.vnext?.[0];
  const user = server?.users?.[0];
  const address = String(server?.address || "").trim();
  const port = Number(server?.port);
  const uuid = String(user?.id || "");
  if (!address || !uuid || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const stream = outbound.streamSettings || {};
  const reality = stream.realitySettings || {};
  const tls = stream.tlsSettings || {};
  const ws = stream.wsSettings || {};
  const grpc = stream.grpcSettings || {};
  const xhttp = stream.xhttpSettings || {};
  return normalizeProxyConfig({
    protocol,
    name: outbound.tag || `${address}:${port}`,
    address, port, uuid,
    alterId: Number(user?.alterId) || 0,
    flow: user?.flow || "",
    network: stream.network || "tcp",
    security: stream.security || "none",
    serverName: reality.serverName || tls.serverName || "",
    fingerprint: reality.fingerprint || tls.fingerprint || "",
    publicKey: reality.publicKey || "",
    shortId: reality.shortId || "",
    spiderX: reality.spiderX || "/",
    alpn: Array.isArray(tls.alpn) ? tls.alpn : [],
    path: xhttp.path || ws.path || "",
    mode: xhttp.mode || (grpc.multiMode ? "multi" : ""),
    xhttpExtra: xhttp.extra ?? (xhttp.downloadSettings ? { downloadSettings: xhttp.downloadSettings } : null),
    xPaddingBytes: xhttp.xPaddingBytes || "",
    host: xhttp.host || ws.headers?.Host || ws.headers?.host || "",
    serviceName: grpc.serviceName || "",
    authority: grpc.authority || ""
  });
}

function decodeSubscriptionUtf8(binary) {
  try { return decodeURIComponent(Array.from(binary, ch => "%" + ch.charCodeAt(0).toString(16).padStart(2, "0")).join("")); }
  catch { return binary; }
}

// Both CGI and cron wrap the HTTP response in base64. The provider can
// supply raw JSON/URIs or a second (possibly unpadded, URL-safe) layer.
function decodeSubscriptionBody(encoded) {
  const body = decodeSubscriptionUtf8(atob(encoded));
  const compact = body.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return body;
  try {
    const decoded = decodeSubscriptionUtf8(atob(compact + "=".repeat((4 - compact.length % 4) % 4)));
    if (/^[\[{]/.test(decoded.trim()) || /^\s*[a-z0-9]+:\/\//im.test(decoded)) return decoded;
  } catch { /* Malformed data is handled as an unrecognised subscription. */ }
  return body;
}

// Accept URI-per-line feeds and JSON containing URI strings or native outbounds.
function parseSubscriptionText(rawText) {
  const configs = [];
  const errors = [];
  const seen = new Set();
  let invalidIdentity = false;
  const addConfig = (config) => {
    if (!config) return;
    if (!validTransport(config) || (config.rimeId && seen.has(config.rimeId))) {
      errors.push({ error: "Invalid profile or duplicate rimeId" });
      invalidIdentity = true;
      return;
    }
    if (config.rimeId) seen.add(config.rimeId);
    const key = transportKey(config);
    if (seen.has(key)) return;
    seen.add(key);
    configs.push(config);
  };
  const addUri = (value) => {
    const result = parseSubscriptionUri(value);
    if (!result) return;
    if (result.ok) addConfig(result.config);
    else {
      if (/[?&]rimeId=/.test(value)) invalidIdentity = true;
      errors.push({ error: "Invalid subscription URI" });
    }
  };
  const visitJson = (value) => {
    if (typeof value === "string") {
      for (const part of value.split(/\r?\n/)) addUri(part.trim());
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visitJson);
      return;
    }
    if (!value || typeof value !== "object") return;
    addConfig(parseSingboxSubscriptionOutbound(value));
    addConfig(parseXraySubscriptionOutbound(value));
    Object.values(value).forEach(visitJson);
  };

  const text = String(rawText || "").trim();
  try {
    visitJson(JSON.parse(text));
  } catch {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) continue;
      addUri(trimmed);
    }
  }
  return { configs: invalidIdentity ? [] : configs, errors, invalidIdentity };
}

// Build xray outbound `streamSettings` from a normalized proxy config.
// Branches on `security` (reality | tls | none) and `network` (tcp | ws).
// Returns the streamSettings object for the outbound.
function buildStreamSettings(cfg) {
  const network = (cfg.network || "tcp").toLowerCase();
  const security = (cfg.security || "none").toLowerCase();

  const ss = {
    network,
    security: security === "none" ? "none" : security
  };

  if (security === "reality") {
    ss.realitySettings = {
      publicKey: cfg.publicKey || "",
      fingerprint: cfg.fingerprint || "random",
      serverName: cfg.serverName || "",
      shortId: cfg.shortId || "",
      spiderX: cfg.spiderX || "/"
    };
  } else if (security === "tls") {
    ss.tlsSettings = {
      serverName: cfg.serverName || cfg.address || "",
      fingerprint: cfg.fingerprint || "chrome",
      allowInsecure: false
    };
    if (network === "xhttp" && !cfg.fingerprint) delete ss.tlsSettings.fingerprint;
    if (Array.isArray(cfg.alpn) && cfg.alpn.length) {
      ss.tlsSettings.alpn = cfg.alpn.slice();
    }
  }

  if (network === "ws") {
    ss.wsSettings = {
      path: cfg.path || "/",
      headers: cfg.host ? { Host: cfg.host } : {}
    };
  } else if (network === "grpc") {
    ss.grpcSettings = {
      // Prefer explicit serviceName; fall back to path (vmess-legacy).
      serviceName: cfg.serviceName || cfg.path || "",
      // multi/gun modes — multiMode flips to true for "multi", everything
      // else (default "gun") stays false. xray will use single-stream when
      // multiMode is false.
      multiMode: String(cfg.mode || "").toLowerCase() === "multi"
    };
    if (cfg.authority) ss.grpcSettings.authority = cfg.authority;
  } else if (network === "xhttp") {
    // XHTTP — xray's modern transport: HTTP/2 or HTTP/3 frames that look
    // like normal browser traffic. Best paired with Reality for DPI evasion.
    // mode determines upload framing: "auto" lets xray pick, "stream-one"
    // is the stealthiest single-stream variant.
    const mode = (cfg.mode || "auto").toLowerCase();
    ss.xhttpSettings = {
      mode,
      path: cfg.path || "/",
      host: cfg.host || ""
    };
    // `extra` carries the stream-up tuning that servers really care about
    // (scMaxEachPostBytes, scMaxConcurrentPosts, scMinPostsIntervalMs,
    // xPaddingBytes, noGRPCHeader). Prefer the full provider-supplied blob;
    // fall back to the xPaddingBytes shortcut so older keys still work.
    if (cfg.xhttpExtra && typeof cfg.xhttpExtra === "object") {
      ss.xhttpSettings.extra = cfg.xhttpExtra;
    } else if (cfg.xPaddingBytes) {
      ss.xhttpSettings.extra = { xPaddingBytes: cfg.xPaddingBytes };
    }
  }

  return ss;
}

function normalizeMuxConfig(config) {
  const source = config || {};
  let mode = source.mode;
  if (!mode) {
    if (source.enabled === true) {
      const tcpConcurrency = Number(source.concurrency);
      const xudpConcurrency = Number(source.xudpConcurrency);
      mode = tcpConcurrency < 0 && xudpConcurrency > 0 ? "xudp" : "off";
    } else {
      mode = "off";
    }
  }
  if (!MUX_MODES.has(mode)) {
    mode = Number(source.xudpConcurrency) > 0 ? "xudp" : "off";
  }

  const xudpProxyUDP443 = MUX_UDP443_MODES.has(source.xudpProxyUDP443)
    ? source.xudpProxyUDP443
    : "reject";

  return {
    mode,
    tcpConcurrency: 8,
    xudpConcurrency: clampInt(source.xudpConcurrency, 8, 1, 1024),
    xudpProxyUDP443
  };
}

function buildMuxObject(config) {
  const mux = normalizeMuxConfig(config);
  if (mux.mode === "off") {
    return { enabled: false };
  }
  if (mux.mode === "xudp") {
    return {
      enabled: true,
      concurrency: -1,
      xudpConcurrency: mux.xudpConcurrency,
      xudpProxyUDP443: mux.xudpProxyUDP443
    };
  }
  return { enabled: false };
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function isProxyConfigEmpty(config) {
  return !config.address && !config.port && !config.uuid && !config.password
    && !config.publicKey && !config.serverName && !config.shortId;
}

function normalizeState(input) {
  // Guard against null / arrays / primitives. Both loadState (localStorage)
  // and remote fetch can return JSON literals other than a plain object;
  // reading `.profiles` on null throws and crashes bootstrap.
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    input = {};
  }
  if (Array.isArray(input.profiles)) {
    const profiles = input.profiles.map(normalizeProfile).filter(Boolean);
    const safeProfiles = profiles.length ? profiles : cloneFallback().profiles;
    const activeProfileId = safeProfiles.some((profile) => profile.id === input.activeProfileId)
      ? input.activeProfileId
      : safeProfiles[0].id;

    return {
      activeProfileId,
      profiles: safeProfiles
    };
  }

  return {
    activeProfileId: "profile-main",
    profiles: [
      normalizeProfile({
        id: "profile-main",
        name: input.profileName || T.profileName,
        domainStrategy: input.domainStrategy || "IPIfNonMatch",
        fallbackOutbound: input.fallbackOutbound || "direct",
        proxyConfig: input.proxyConfig,
        muxConfig: input.muxConfig,
        groups: input.groups
      })
    ]
  };
}

function createEmptyGroup() {
  return {
    id: newId(),
    name: T.newGroup,
    note: "",
    enabled: true,
    outboundTag: "vless-reality",
    domains: [],
    cidrs: []
  };
}

function cloneFallback() {
  return JSON.parse(JSON.stringify(fallbackState));
}

function createEmptyProfile(name = T.defaultProfileName) {
  return {
    id: newId(),
    name,
    domainStrategy: "IPIfNonMatch",
    fallbackOutbound: "direct",
    proxyConfig: createDefaultProxyConfig(),
    muxConfig: createDefaultMuxConfig(),
    proxies: [],
    subscriptions: [],
    activeProxyId: null,
    groups: [createEmptyGroup()]
  };
}

function cloneProfile(profile) {
  return JSON.parse(JSON.stringify(profile));
}

// Only allow characters that are safe as HTML attribute values without
// escaping, and are stable across state.json round-trips. Rejects things
// like `x"><script>` that would break out of `value="${id}"` templates
// on import of a malicious state.json.
function sanitizeId(raw, fallbackPrefix) {
  const s = String(raw == null ? "" : raw).replace(/[^A-Za-z0-9_-]/g, "");
  if (s && s.length <= 128) return s;
  return `${fallbackPrefix}-${newId()}`;
}

// Coerce a proxy port to a valid integer 1..65535. Anything else (empty,
// non-numeric, `<img onerror>`, out-of-range) collapses to empty string so
// the UI can't render attacker-controlled markup around it.
function sanitizeProxyPort(raw) {
  if (raw === "" || raw == null) return "";
  const n = Number(raw);
  if (!Number.isFinite(n)) return "";
  const i = Math.trunc(n);
  if (i < 1 || i > 65535) return "";
  return i;
}

function normalizeProxyEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const config = normalizeProxyConfig(entry.config);
  config.port = sanitizeProxyPort(config.port);
  const hasAuth = config.protocol === "masque" ? config.authorization
    : config.protocol === "hysteria2" ? config.password : config.uuid;
  if (!validTransport(config) || !config.address || !hasAuth || !config.port) return null;
  return {
    id: sanitizeId(entry.id, "proxy"),
    name: String(entry.name || config.address || "Unnamed"),
    source: entry.source || "manual",
    config,
    stale: entry.stale === true
  };
}

function normalizeSubscriptionEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const url = String(entry.url || "").trim();
  if (!url) return null;
  return {
    id: sanitizeId(entry.id, "sub"),
    name: String(entry.name || url.replace(/^https?:\/\//, "").slice(0, 32)),
    url,
    sendHwid: entry.sendHwid === true,
    autoRefresh: entry.autoRefresh === true,
    autoFailover: entry.autoRefresh === true && entry.autoFailover === true,
    autoRefreshIntervalHours: Number(entry.autoRefreshIntervalHours) > 0 ? Number(entry.autoRefreshIntervalHours) : 6,
    lastFetched: Number.isFinite(entry.lastFetched) ? entry.lastFetched : null,
    lastRefreshAttempt: Number.isFinite(entry.lastRefreshAttempt) ? entry.lastRefreshAttempt : null,
    lastFailoverAt: Number.isFinite(entry.lastFailoverAt) ? entry.lastFailoverAt : null,
    lastFailoverFrom: entry.lastFailoverFrom ? sanitizeId(entry.lastFailoverFrom, "proxy") : null,
    lastFailoverTo: entry.lastFailoverTo ? sanitizeId(entry.lastFailoverTo, "proxy") : null,
    lastError: entry.lastError ? String(entry.lastError).slice(0, 200) : null
  };
}

function normalizeProfile(profile) {
  const groups = (Array.isArray(profile.groups) ? profile.groups : []).map((group) => {
    const normalized = {
    id: group.id || newId(),
    name: group.name || T.newGroup,
    note: group.note || "",
    enabled: group.enabled !== false,
    outboundTag: (group.outboundTag === "direct" ? "bypass" : (group.outboundTag || "vless-reality")),
    domains: uniq(Array.isArray(group.domains) ? group.domains : []),
    cidrs: uniq(Array.isArray(group.cidrs) ? group.cidrs : [])
    };
    return typeof AntiGoblinServices !== "undefined" && Array.isArray(group.serviceIds)
      ? AntiGoblinServices.normalizeGroup({ ...normalized, serviceIds: group.serviceIds,
        serviceManualDomains: group.serviceManualDomains, serviceManualCidrs: group.serviceManualCidrs,
        serviceVoiceEnabled: group.serviceVoiceEnabled, serviceVoiceCidrs: group.serviceVoiceCidrs }) : normalized;
  });

  // New multi-key fields with shape normalization
  const proxies = (Array.isArray(profile.proxies) ? profile.proxies : [])
    .map(normalizeProxyEntry)
    .filter(Boolean);
  const subscriptions = (Array.isArray(profile.subscriptions) ? profile.subscriptions : [])
    .map(normalizeSubscriptionEntry)
    .filter(Boolean);

  const legacy = normalizeProxyConfig(profile.proxyConfig);

  // Migration: if proxies[] is empty but legacy proxyConfig has real fields,
  // create proxies[0] from legacy. Idempotent — running again no-ops since
  // the migrated proxy is already present.
  if (proxies.length === 0 && legacy.address && (legacy.uuid || legacy.password || legacy.authorization) && validTransport(legacy)) {
    proxies.push({
      id: `proxy-${newId()}`,
      name: legacy.address || "Legacy",
      source: "manual",
      config: legacy
    });
  }

  // Validate activeProxyId: must reference an existing proxy.
  let activeProxyId = profile.activeProxyId || null;
  if (activeProxyId && !proxies.some((p) => p.id === activeProxyId)) {
    activeProxyId = null;
  }
  if (!activeProxyId && proxies.length) {
    activeProxyId = firstAvailable(proxies);
  }

  return {
    id: profile.id || newId(),
    name: profile.name || T.defaultProfileName,
    domainStrategy: profile.domainStrategy || "IPIfNonMatch",
    fallbackOutbound: profile.fallbackOutbound || "direct",
    proxyConfig: legacy,
    muxConfig: normalizeMuxConfig(profile.muxConfig),
    proxies,
    subscriptions,
    activeProxyId,
    groups: groups.length ? groups : [createEmptyGroup()]
  };
}

// Return the proxy config that should drive the xray outbound. Prefers the
// active entry in profile.proxies[]; falls back to legacy profile.proxyConfig
// when nothing is selected (e.g. fresh install before user picks a key).
function getActiveProxyConfig(profile) {
  if (!profile) return createDefaultProxyConfig();
  const proxies = Array.isArray(profile.proxies) ? profile.proxies : [];
  if (proxies.length && profile.activeProxyId) {
    const active = proxies.find((p) => p.id === profile.activeProxyId);
    if (active && active.config) return normalizeProxyConfig(active.config);
  }
  if (proxies.length) {
    const id = firstAvailable(proxies);
    return normalizeProxyConfig(proxies.find(p => p.id === id)?.config || proxies[0].config);
  }
  return normalizeProxyConfig(profile.proxyConfig);
}

function getActiveProfile() {
  const profiles = state?.profiles || [];
  return profiles.find((profile) => profile.id === state.activeProfileId) || profiles[0] || null;
}

function newId() {
  if (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  return `id-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function encodeBase64Unicode(value) {
  const bytes = new TextEncoder().encode(String(value || ""));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function splitLinesOrCsv(text) {
  return uniq(
    text
      .split(/\r?\n|,/g)
      .map((item) => item.trim())
      .filter(Boolean)
  );
}

// Import route sources without forcing users to hand-extract hundreds of
// entries. Supports plain newline/CSV lists and JSON documents such as
// iplist.opencck.org responses. Only values that pass the existing domain
// or IPv4/CIDR validators are retained; IPv6 is intentionally excluded
// because the current runtime routes IPv4 ipsets only.
function parseRouteListText(text) {
  const domains = [];
  const cidrs = [];
  const collect = (value) => {
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    if (value && typeof value === "object") {
      Object.values(value).forEach(collect);
      return;
    }
    if (typeof value !== "string") return;
    for (const item of splitLinesOrCsv(value)) {
      if (looksLikeIpOrCidr(item)) cidrs.push(item);
      else if (looksLikeDomain(item)) domains.push(item.toLowerCase());
    }
  };

  const raw = String(text || "").trim();
  if (!raw) return { domains: [], cidrs: [] };
  try {
    collect(JSON.parse(raw));
  } catch {
    collect(raw);
  }
  return {
    domains: dedupeDomainsList(domains),
    cidrs: dedupeCidrsList(cidrs)
  };
}

function uniq(items) {
  return [...new Set((items || []).map((item) => String(item).trim()).filter(Boolean))];
}

function statPill(text) {
  return `<span class="stat-pill">${escapeHtml(text)}</span>`;
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "");
}

function downloadJson(fileName, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

// True if string looks like a valid domain (one or more labels, dots,
// no IP-like all-numeric labels, no slashes, no spaces).
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const GEOSITE_RE = /^geosite:[a-z0-9][a-z0-9_!-]{0,63}(?:@!?[a-z0-9][a-z0-9_-]{0,63})*$/;
const GEOIP_RE = /^geoip:[a-z0-9][a-z0-9_-]{0,63}$/;
function isGeoSiteRule(str) { return GEOSITE_RE.test(String(str || "").trim().toLowerCase()); }
function isGeoIpRule(str) { return GEOIP_RE.test(String(str || "").trim().toLowerCase()); }
function looksLikeDomain(str) {
  const s = String(str || "").trim().toLowerCase();
  if (!s) return false;
  if (isGeoSiteRule(s)) return true;
  if (/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(s)) return false;
  return DOMAIN_RE.test(s);
}
// True if string is a valid IP or IP/mask CIDR.
function looksLikeIpOrCidr(str) {
  return isGeoIpRule(str) || parseCidrEntry(str) !== null;
}

// Split a list into {valid, invalid} based on a predicate.
function partitionList(list, isValid) {
  const valid = [];
  const invalid = [];
  for (const entry of (list || [])) {
    const trimmed = String(entry || "").trim();
    if (!trimmed) continue;
    if (isValid(trimmed)) valid.push(trimmed);
    else invalid.push(trimmed);
  }
  return { valid, invalid };
}

// Dedupe domains: drop subdomains already covered by a parent domain
// in the same list. Match xray's default "domain" rule semantics — a
// rule for foo.com matches foo.com itself plus any *.foo.com.
function dedupeDomainsList(list) {
  const all = [...new Set((list || [])
    .map((d) => String(d || "").trim().toLowerCase())
    .filter(Boolean))];
  const geoRules = all.filter(isGeoSiteRule);
  const cleaned = all.filter((item) => !isGeoSiteRule(item));
  if (cleaned.length <= 1) return [...cleaned, ...geoRules];

  const reversed = cleaned.map((d) => ({
    original: d,
    key: d.split(".").reverse().join(".")
  }));
  reversed.sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));

  const kept = [];
  for (const item of reversed) {
    const covered = kept.some((parent) =>
      item.key === parent.key || item.key.startsWith(parent.key + ".")
    );
    if (!covered) kept.push(item);
  }
  return [...kept.map((item) => item.original), ...geoRules];
}

// Parse "1.2.3.4" or "1.2.3.0/24" into {network, mask}. Returns null
// for anything that isn't a valid IPv4 address or CIDR.
function parseCidrEntry(str) {
  const trimmed = String(str || "").trim();
  if (!trimmed) return null;
  let ip;
  let mask;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx >= 0) {
    ip = trimmed.slice(0, slashIdx);
    mask = parseInt(trimmed.slice(slashIdx + 1), 10);
    if (!Number.isFinite(mask) || mask < 0 || mask > 32) return null;
  } else {
    ip = trimmed;
    mask = 32;
  }
  const octets = ip.split(".");
  if (octets.length !== 4) return null;
  let intIp = 0;
  for (const o of octets) {
    if (!/^\d+$/.test(o)) return null;
    const n = Number(o);
    if (n < 0 || n > 255) return null;
    intIp = (intIp * 256) + n;
  }
  const maskBits = mask === 0 ? 0 : (0xFFFFFFFF << (32 - mask)) >>> 0;
  const network = (intIp & maskBits) >>> 0;
  return { original: trimmed, network, mask };
}

// Dedupe CIDR/IP list: drop entries fully contained in a wider entry.
// Invalid entries pass through untouched (so users see their typos).
function dedupeCidrsList(list) {
  const seen = new Set();
  const valid = [];
  const invalid = [];
  const geoRules = [];
  for (const entry of (list || [])) {
    const trimmed = String(entry || "").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (isGeoIpRule(key)) {
      geoRules.push(key);
      continue;
    }
    const parsed = parseCidrEntry(trimmed);
    if (parsed) valid.push(parsed);
    else invalid.push(trimmed);
  }
  valid.sort((a, b) => a.mask - b.mask);
  const kept = [];
  for (const item of valid) {
    const covered = kept.some((parent) => {
      if (parent.mask > item.mask) return false;
      const parentBits = parent.mask === 0 ? 0 : (0xFFFFFFFF << (32 - parent.mask)) >>> 0;
      return ((item.network & parentBits) >>> 0) === parent.network;
    });
    if (!covered) kept.push(item);
  }
  return [...kept.map((k) => k.original), ...geoRules, ...invalid];
}

function showFieldFlash(el, text) {
  const host = el.parentElement;
  if (!host) return;
  if (getComputedStyle(host).position === "static") {
    host.style.position = "relative";
  }
  let note = host.querySelector(".field-flash");
  if (!note) {
    note = document.createElement("div");
    note.className = "field-flash";
    host.appendChild(note);
  }
  note.textContent = text;
  note.classList.remove("field-flash-show");
  void note.offsetWidth;
  note.classList.add("field-flash-show");
}

function pushDebug(message) {
  const stamp = new Date().toLocaleTimeString("ru-RU");
  debugState.messages.push(`[${stamp}] ${message}`);
  debugState.messages = debugState.messages.slice(-8);
  console.log(message);
}

function formatMessage(template, values = {}) {
  return String(template || "").replace(/\{(\w+)\}/g, (_, key) => values[key] ?? "");
}

// Locale-aware pluralization. `formsKey` names a LOCALES entry like
// `keysPluralForms` (an object keyed by Intl.PluralRules categories:
// one/few/many/other for ru, one/other for en). Returns "{n} {form}".
function pluralize(n, formsKey) {
  const forms = (T && T[formsKey]) || {};
  let category = "other";
  try {
    category = new Intl.PluralRules(currentLang === "en" ? "en" : "ru").select(n);
  } catch (_) { /* older engines: keep "other" */ }
  const form = forms[category] || forms.other || "";
  return `${n} ${form}`;
}

function applyTranslations() {
  renderDevicePolicy();
  document.documentElement.lang = currentLang;
  document.title = T.documentTitle;
  const servicesButton = document.getElementById("addServicesBtn");
  const details = document.getElementById("profileDetailsSummary");
  if (details) details.textContent = interfaceText("details");
  const updateButton = document.getElementById("updateAppBtn");
  if (updateButton) updateButton.textContent = interfaceText(appUpdateActive ? "updating" : "update");
  const version = document.getElementById("appVersion");
  if (version && !version.textContent) version.textContent = `v${APP_VERSION}`;
  if (servicesButton && typeof AntiGoblinServices !== "undefined") servicesButton.textContent = serviceLabels().add;
  AUTH_REQUIRED_MESSAGE = T.authRequiredMessage;
  AUTH_LOGIN_HINT = T.authLoginHint;

  if (els.langSelect) els.langSelect.value = currentLang;

  if (els.authRouterBtn) els.authRouterBtn.textContent = T.authRouter;
  if (els.authTitle) els.authTitle.textContent = T.authTitle;
  if (els.authLead) els.authLead.textContent = T.authLoginHint;
  if (els.authLoginLabel) els.authLoginLabel.textContent = T.authLoginLabel;
  if (els.authPasswordLabel) els.authPasswordLabel.textContent = T.authPasswordLabel;
  if (els.authSubmitBtn) els.authSubmitBtn.textContent = T.authSubmit;
  if (els.langLabel) els.langLabel.textContent = T.langLabel;
  if (els.heroTitle) els.heroTitle.textContent = T.heroTitle;
  if (els.heroLead) els.heroLead.textContent = T.heroLead;
  if (els.profileKicker) els.profileKicker.textContent = T.profileKicker;
  if (els.profileTitle) els.profileTitle.textContent = T.profileTitle;
  if (els.activeProfileLabel) els.activeProfileLabel.textContent = T.activeProfileLabel;
  if (els.profileNameLabel) els.profileNameLabel.textContent = T.profileNameLabel;
  if (els.domainStrategyLabel) els.domainStrategyLabel.textContent = T.domainStrategyLabel;
  if (els.fallbackLabel) els.fallbackLabel.textContent = T.fallbackLabel;
  if (els.proxyTitle) els.proxyTitle.textContent = T.proxyPanelTitle || T.proxyTitle;
  if (els.subsHeading) els.subsHeading.textContent = T.subsHeading;
  if (els.manualKeysHeading) els.manualKeysHeading.textContent = T.manualKeysHeading;
  if (els.activeKeyHeading) els.activeKeyHeading.textContent = T.activeKeyHeading;
  if (els.addManualKeyBtn) els.addManualKeyBtn.textContent = T.addManualKeyBtn;
  if (els.addSubscriptionBtn) els.addSubscriptionBtn.textContent = T.addSubscriptionBtn;
  if (els.probeProxyBtn) els.probeProxyBtn.textContent = T.probeActiveBtn || T.probeProxyBtn;
  if (els.keyNameLabelSpan) els.keyNameLabelSpan.textContent = T.keyNameLabel;
  if (els.manualKeyName) els.manualKeyName.placeholder = T.keyNamePlaceholder || "My VPN";
  if (els.advancedFieldsSummary) els.advancedFieldsSummary.textContent = T.advancedFieldsSummary;
  if (els.saveManualKeyBtn) els.saveManualKeyBtn.textContent = T.saveBtn;
  if (els.cancelManualKeyBtn) els.cancelManualKeyBtn.textContent = T.cancelBtn;
  if (els.newSubTitle) els.newSubTitle.textContent = T.newSubTitle;
  if (els.subNameLabelSpan) els.subNameLabelSpan.textContent = T.subNameLabel;
  if (els.newSubscriptionName) els.newSubscriptionName.placeholder = T.subNamePlaceholder;
  if (els.subUrlLabelSpan) els.subUrlLabelSpan.textContent = T.subUrlLabel;
  if (els.saveSubscriptionBtn) els.saveSubscriptionBtn.textContent = T.saveSubscriptionBtn;
  if (els.cancelSubscriptionBtn) els.cancelSubscriptionBtn.textContent = T.cancelBtn;
  if (els.importProxyBtn) els.importProxyBtn.textContent = T.parseUriBtn || T.importProxyBtn;
  if (els.proxyUrlLabel) els.proxyUrlLabel.textContent = T.proxyUrlLabel;
  if (els.proxyAddressLabel) els.proxyAddressLabel.textContent = T.proxyAddressLabel;
  if (els.proxyPortLabel) els.proxyPortLabel.textContent = T.proxyPortLabel;
  if (els.muxKicker) els.muxKicker.textContent = T.muxKicker;
  if (els.muxTitle) els.muxTitle.textContent = T.muxTitle;
  if (els.muxModeLabel) els.muxModeLabel.textContent = T.muxModeLabel;
  if (els.muxUdp443Label) els.muxUdp443Label.textContent = T.muxUdp443Label;
  if (els.muxXudpConcurrencyLabel) els.muxXudpConcurrencyLabel.textContent = T.muxXudpConcurrencyLabel;
  if (els.muxMode) {
    const optionLabels = {
      off: T.muxModeOff,
      xudp: T.muxModeXudp
    };
    for (const option of els.muxMode.options) {
      option.textContent = optionLabels[option.value] || option.value;
    }
  }
  if (els.previewKicker) els.previewKicker.textContent = T.previewKicker;
  if (els.previewTitle) els.previewTitle.textContent = T.previewTitle;
  if (els.groupsKicker) els.groupsKicker.textContent = T.groupsKicker;
  if (els.groupsTitle) els.groupsTitle.textContent = T.groupsTitle;
  if (els.geodataTitle) els.geodataTitle.textContent = T.geodataTitle;
  if (els.geodataHint) els.geodataHint.textContent = T.geodataHint;
  if (els.updateGeodataBtn && !els.updateGeodataBtn.disabled) els.updateGeodataBtn.textContent = T.geodataUpdate;

  if (els.importStateBtn) els.importStateBtn.textContent = T.importBtn;
  if (els.exportStateBtn) els.exportStateBtn.textContent = T.exportBtn;
  if (els.repairRuntimeBtn) els.repairRuntimeBtn.textContent = T.repairBtn;
  if (els.saveApplyBtn) els.saveApplyBtn.textContent = T.saveApplyBtn;
  if (els.logoutBtn) els.logoutBtn.textContent = T.logoutBtn;
  if (els.addProfileBtn) els.addProfileBtn.textContent = T.addProfileBtn;
  if (els.duplicateProfileBtn) els.duplicateProfileBtn.textContent = T.duplicateProfileBtn;
  if (els.removeProfileBtn) els.removeProfileBtn.textContent = T.removeProfileBtn;
  if (els.saveStateBtn) els.saveStateBtn.textContent = T.saveStateBtn;
  if (els.addGroupBtn) els.addGroupBtn.textContent = T.addGroupBtn;

  if (els.importStateBtn) els.importStateBtn.title = T.importStateTitle;
  if (els.exportStateBtn) els.exportStateBtn.title = T.exportStateTitle;
  if (els.saveStateBtn) els.saveStateBtn.title = T.saveStateTitle;
  if (els.saveApplyBtn) els.saveApplyBtn.title = T.saveApplyTitle;
  if (els.repairRuntimeBtn) els.repairRuntimeBtn.title = T.repairTitle;
  if (els.importProxyBtn) els.importProxyBtn.title = T.importProxyTitle;
  if (els.probeProxyBtn) els.probeProxyBtn.title = T.probeProxyTitle;
  if (els.logoutBtn) els.logoutBtn.title = T.logoutTitle || "";

  if (els.profileName) els.profileName.placeholder = T.profileName;

  if (els.healthKicker) els.healthKicker.textContent = T.healthKicker;
  if (els.healthTitle) els.healthTitle.textContent = T.healthTitle;
  if (els.refreshHealthBtn) els.refreshHealthBtn.textContent = T.healthRefreshBtn;
  if (els.restartXrayBtn) els.restartXrayBtn.textContent = T.restartXrayBtn;
  if (els.restartSingboxBtn) els.restartSingboxBtn.textContent = T.restartSingboxBtn;
  if (els.restartSelfhealBtn) els.restartSelfhealBtn.textContent = T.restartSelfhealBtn;
  if (els.logsSelectLabel) els.logsSelectLabel.textContent = T.logsSelectLabel;
  if (els.logsLinesLabel) els.logsLinesLabel.textContent = T.logsLinesLabel;
  if (els.loadLogsBtn) els.loadLogsBtn.textContent = T.loadLogsBtn;
  if (els.logsCopyBtn && !els.logsCopyBtn.classList.contains("copied")) {
    els.logsCopyBtn.textContent = T.logsCopyBtn;
  }
}
