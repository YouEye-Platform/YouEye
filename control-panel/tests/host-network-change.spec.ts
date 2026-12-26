// Run: node --import tsx --test tests/host-network-change.spec.ts
// Settings → System → This machine: an admin changes the box's address (DHCP or a fixed one) in a sheet that says what
// will happen; the Wired network card then follows the change (Keep and Undo with the time left, or why it went back),
// every Settings page shows one line while it waits for Keep, and the Screen card sets when the box's screen turns off.
import test from "node:test";
import { loadSource } from "./fixtures/update-provider-harness";
import assert from "node:assert/strict";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import {
  HostNetworkCard, NetworkChangeForm, NetworkChangeProgress, WiFiForm, draftFrom, type HostNetworkView,
} from "../src/components/settings-shell/host-network-card";
import { NetworkKeepNotice } from "../src/components/settings-shell/network-keep-line";
import { ScreenOffCard } from "../src/components/settings-shell/screen-off-card";
import { checkIpv4Draft, subnetPrefix, toSpineIpv4, type Ipv4Draft } from "../src/lib/host-network/ipv4-setting";
import { keepSecondsLeft, minutesSeconds } from "../src/lib/host-network/change";
import { EMPTY_PICKER, mergeNetworks, pickerText, signalStrength, wifiPicker, type WiFiPicker, type WiFiPickerEvent, type WiFiRow } from "../src/lib/host-network/wifi-list";
import { BUSY_MS, HELD_MS, LOOK_FOR_MS, SCAN_AGAIN_MS, lookForWiFi } from "../src/lib/host-network/wifi-look";
import type { SpineNetworkChange, WiFiNetwork, WiFiScan } from "../src/lib/spine/client";

const catalogue = (locale: string) => JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));
const english = catalogue("en");
const NOW = "2026-12-13T12:00:00Z";

function render(element: ReactElement, locale = "en") {
  const html = renderToStaticMarkup(createElement(NextIntlClientProvider, {
    locale, messages: catalogue(locale), timeZone: "UTC", now: new Date(NOW),
  }, element));
  assert.doesNotMatch(html, /MISSING_MESSAGE|hostNetwork\.|screenOff\./);
  return html;
}
const text = (html: string) => html.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'").replaceAll("&quot;", '"');

const STATUS: HostNetworkView = {
  schema: "youeye.host-network-status.v1", phase: "ready", adapter: "enp1s0", kind: "ethernet", ipv4_mode: "dhcp",
  ipv4_address: "192.168.1.23", ipv4_prefix: 24, ipv4_gateway: "192.168.1.1", ipv4_dns: "192.168.1.1",
  wifi_supported: false, can_configure_locally: true, saved_ipv4: { mode: "dhcp" }, now: NOW,
};

function change(patch: Partial<SpineNetworkChange>): SpineNetworkChange {
  return {
    schema: "youeye.network-change.v1", id: "c1", phase: "applying",
    requested: { mode: "static", address: "192.168.1.50/24", gateway: "192.168.1.1", dns: "192.168.1.1" },
    previous: { mode: "dhcp" }, previous_address: "192.168.1.23", started_at: NOW, updated_at: NOW, ...patch,
  };
}

const noop = () => {};
function form(draft: Ipv4Draft, fieldErrors = {}, formError = "") {
  return render(createElement(NetworkChangeForm, {
    draft, onDraft: noop, fieldErrors, formError, busy: false, currentAddress: "192.168.1.23", onSubmit: noop, onCancel: noop,
  }));
}

test("the subnet is a prefix or a mask, and Spine gets the address as a.b.c.d/nn", () => {
  assert.equal(subnetPrefix("24"), 24);
  assert.equal(subnetPrefix("/16"), 16);
  assert.equal(subnetPrefix("255.255.255.0"), 24);
  assert.equal(subnetPrefix("255.255.240.0"), 20);
  assert.equal(subnetPrefix("255.0.255.0"), null, "a mask with a gap");
  assert.equal(subnetPrefix("33"), null);
  assert.equal(subnetPrefix("abc"), null);
  const draft: Ipv4Draft = { mode: "static", address: " 192.168.1.50 ", subnet: "255.255.255.0", gateway: "192.168.1.1", dns: "1.1.1.1" };
  assert.deepEqual(toSpineIpv4(draft), { ok: true, ipv4: { mode: "static", address: "192.168.1.50/24", gateway: "192.168.1.1", dns: "1.1.1.1" } });
  assert.deepEqual(toSpineIpv4({ ...draft, address: "10.0.0.5/8", subnet: "" }),
    { ok: true, ipv4: { mode: "static", address: "10.0.0.5/8", gateway: "192.168.1.1", dns: "1.1.1.1" } });
  // A prefix typed after the address and a Subnet that says another one: neither silently wins.
  assert.deepEqual(toSpineIpv4({ ...draft, address: "10.0.0.5/16", subnet: "24", gateway: "10.0.0.1" }), { ok: false, field: "subnet", problem: "subnet_mismatch" });
  assert.deepEqual(toSpineIpv4({ ...draft, address: "10.0.5.5/16", subnet: "24", gateway: "10.0.0.1" }), { ok: false, field: "subnet", problem: "subnet_mismatch" });
  assert.deepEqual(toSpineIpv4({ ...draft, address: "10.0.0.5/16", subnet: "255.255.0.0", gateway: "10.0.0.1" }),
    { ok: true, ipv4: { mode: "static", address: "10.0.0.5/16", gateway: "10.0.0.1", dns: "1.1.1.1" } });
  assert.deepEqual(toSpineIpv4({ ...draft, address: "10.0.0.5/x", subnet: "24" }), { ok: false, field: "address", problem: "address_invalid" });
  assert.deepEqual(toSpineIpv4({ mode: "dhcp", address: "junk", subnet: "", gateway: "", dns: "" }), { ok: true, ipv4: { mode: "dhcp" } });
  assert.deepEqual(toSpineIpv4({ mode: "manual" as "dhcp" }), { ok: false, field: "mode", problem: "mode_invalid" });
});

test("the form's quick check mirrors Spine's rules, one field at a time", () => {
  const good: Ipv4Draft = { mode: "static", address: "192.168.1.50", subnet: "24", gateway: "192.168.1.1", dns: "192.168.1.1" };
  assert.equal(checkIpv4Draft(good).ok, true);
  const problem = (patch: Partial<Ipv4Draft>) => {
    const result = checkIpv4Draft({ ...good, ...patch });
    return result.ok ? "ok" : `${result.field}:${result.problem}`;
  };
  assert.equal(problem({ address: "" }), "address:required");
  assert.equal(problem({ address: "192.168.1.256" }), "address:address_invalid");
  assert.equal(problem({ address: "192.168.01.5" }), "address:address_invalid");
  assert.equal(problem({ subnet: "255.255.0.255" }), "subnet:subnet_invalid");
  assert.equal(problem({ subnet: "31" }), "subnet:prefix_range");
  assert.equal(problem({ subnet: "7" }), "subnet:prefix_range");
  assert.equal(problem({ address: "192.168.1.0" }), "address:network_address");
  assert.equal(problem({ address: "192.168.1.255" }), "address:broadcast_address");
  assert.equal(problem({ address: "127.0.0.2", subnet: "8", gateway: "127.0.0.1" }), "address:address_reserved");
  assert.equal(problem({ address: "169.254.3.4", subnet: "16", gateway: "169.254.0.1" }), "address:address_reserved");
  assert.equal(problem({ address: "224.0.0.9", subnet: "8", gateway: "224.0.0.1" }), "address:address_reserved");
  assert.equal(problem({ gateway: "192.168.2.1" }), "gateway:gateway_outside");
  assert.equal(problem({ gateway: "192.168.1.50" }), "gateway:gateway_is_address");
  // Spine refuses a gateway on the network's own or broadcast address too; the form says so in the person's language.
  assert.equal(problem({ address: "192.168.1.5", gateway: "192.168.1.0" }), "gateway:network_address");
  assert.equal(problem({ address: "192.168.1.5", gateway: "192.168.1.255" }), "gateway:broadcast_address");
  assert.equal(problem({ address: "169.1.2.3", subnet: "8", gateway: "169.254.0.1" }), "gateway:address_reserved");
  assert.equal(problem({ address: "10.0.0.5/16", subnet: "24", gateway: "10.0.0.1" }), "subnet:subnet_mismatch");
  assert.equal(problem({ gateway: "router" }), "gateway:gateway_invalid");
  assert.equal(problem({ dns: "1.1.1.1, 8.8.8.8" }), "dns:dns_invalid");
  assert.equal(problem({ dns: "0.0.0.0" }), "dns:dns_reserved");
  assert.equal(problem({ address: "10.20.30.40", subnet: "255.0.0.0", gateway: "10.0.0.1", dns: "9.9.9.9" }), "ok");
});

test("the form starts from the live values", () => {
  assert.deepEqual(draftFrom(STATUS), { mode: "dhcp", address: "192.168.1.23", subnet: "24", gateway: "192.168.1.1", dns: "192.168.1.1" });
  assert.deepEqual(draftFrom({ ...STATUS, ipv4_mode: "static", ipv4_address: undefined, ipv4_prefix: undefined, ipv4_gateway: undefined,
    ipv4_dns: undefined, saved_ipv4: { mode: "static", address: "10.0.0.5/8", gateway: "10.0.0.1", dns: "10.0.0.2" } }),
  { mode: "static", address: "10.0.0.5", subnet: "8", gateway: "10.0.0.1", dns: "10.0.0.2" });
});

test("DHCP: no address fields, where to find the new address, the DNS hint", () => {
  const html = form(draftFrom(STATUS));
  assert.match(html, /role="radio" aria-checked="true"[^>]*><span[^>]*>Automatic \(DHCP\)/);
  assert.match(html, /role="radio" aria-checked="false"[^>]*><span[^>]*>Fixed address/);
  assert.doesNotMatch(html, />(Address|Subnet|Gateway|DNS server)<\/span>|<input/);
  assert.doesNotMatch(text(html), /router's automatic range/);
  assert.match(text(html), /Find the new address on the box's screen or your router\./);
  assert.match(text(html), /If your router hands out this box as its DNS server, change that on the router too\./);
  assert.match(html, />Apply</);
});

test("a fixed address: four fields, both hints, and where the box moves before it is applied", () => {
  const html = form({ ...draftFrom(STATUS), mode: "static", address: "192.168.1.50" });
  for (const label of ["Address", "Subnet", "Gateway", "DNS server"]) assert.match(html, new RegExp(`>${label}</span>`));
  assert.match(html, /value="192\.168\.1\.50"/);
  assert.match(html, /value="24"/);
  assert.match(text(html), /Pick an address outside your router's automatic range, or reserve it on the router\./);
  assert.match(text(html), /The box moves to 192\.168\.1\.50\. Open it at https:\/\/192\.168\.1\.50\/settings\/system\/machine \(or your box's name\) and press Keep within 5 minutes, or it goes back by itself\./);
  // The same address with another gateway: the box stays.
  assert.match(text(form({ ...draftFrom(STATUS), mode: "static" })), /The box stays at 192\.168\.1\.23\./);
});

test("a bad field shows its message on that field", () => {
  const draft: Ipv4Draft = { mode: "static", address: "192.168.1.50", subnet: "24", gateway: "10.0.0.1", dns: "192.168.1.1" };
  const result = checkIpv4Draft(draft);
  assert.equal(result.ok, false);
  if (result.ok) return;
  const message = english.hostNetwork.problems[result.problem];
  const html = form(draft, { [result.field]: message });
  assert.match(html, /aria-invalid="true" aria-describedby="[^"]*-gateway-error"/);
  assert.match(html, /-gateway-error"[^>]*>The gateway must be inside the box(&#x27;|')s subnet\.</);
  // Spine's own 400 on a field (its words) shows there the same way, and a refusal of the whole change below the form.
  const spine = form(draft, { address: "address 192.168.1.50 is taken" }, "Another network change waits for Keep or Undo.");
  assert.match(spine, /-address-error"[^>]*>address 192\.168\.1\.50 is taken</);
  assert.match(spine, /role="alert">Another network change waits for Keep or Undo\.</);
});

test("while it waits: Keep and Undo with the time left, and the link to the new address", () => {
  const waiting = change({ phase: "waiting_keep", new_address: "192.168.1.50", keep_by: "2026-12-13T12:04:32Z" });
  assert.equal(keepSecondsLeft(waiting, Date.parse(NOW)), 272);
  assert.equal(minutesSeconds(272), "4:32");
  assert.equal(minutesSeconds(5), "0:05");
  assert.equal(keepSecondsLeft(waiting, Date.parse("2026-12-13T12:10:00Z")), 0);
  const html = render(createElement(HostNetworkCard, { isAdmin: true, initial: { ...STATUS, change: waiting } }));
  assert.match(text(html), /Waiting for you: 4:32 left/);
  assert.match(html, />Keep</);
  assert.match(html, />Undo</);
  assert.match(html, /href="https:\/\/192\.168\.1\.50\/settings\/system\/machine"/);
  assert.doesNotMatch(html, />Change</, "no second change while one runs");
  for (const [phase, words] of [["applying", "Applying"], ["checking", "Checking the network"], ["moving", "Moving the box's services"]] as const) {
    const running = text(render(createElement(NetworkChangeProgress, {
      change: change({ phase }), secondsLeft: null, busy: "", error: "", unreachable: true, here: "192.168.1.23", onKeep: noop, onUndo: noop,
    })));
    assert.ok(running.includes(words), phase);
    assert.doesNotMatch(running, /Keep|Undo/);
    assert.match(running, /isn't answering at this address right now/);
  }
});

test("a change that went back shows why; a kept one says so", () => {
  const failed = render(createElement(HostNetworkCard, { isAdmin: true, initial: { ...STATUS,
    change: change({ phase: "failed", error_code: "route_unavailable", detail: "gateway 192.168.1.1 did not answer", updated_at: "2026-12-13T11:58:00Z" }) } }));
  assert.match(text(failed), /Last change \(Dec 13, 2026, 11:58 AM\) went back: The box could not reach its gateway with the new setting\./);
  assert.match(failed, />Change</, "a new change can start");
  const unknown = render(createElement(HostNetworkCard, { isAdmin: true, initial: { ...STATUS,
    change: change({ phase: "undone", error_code: "something_new", detail: "Spine's own reason" }) } }));
  assert.match(text(unknown), /went back: Spine's own reason/);
  const kept = render(createElement(HostNetworkCard, { isAdmin: true, initial: { ...STATUS, change: change({ phase: "kept", new_address: "192.168.1.50" }) } }));
  assert.match(text(kept), /Last change \([^)]+\): kept\./);
  const russian = render(createElement(HostNetworkCard, { isAdmin: true, initial: { ...STATUS, change: change({ phase: "failed", error_code: "not_kept" }) } }), "ru");
  assert.match(text(russian), /«Оставить» не нажали в течение 5 минут\./);
});

test("every reason Spine gives for a change that went back, and every refusal, has words in all five languages", () => {
  // Spine's codes: the boot network step's (network.sh), and the change's own (networkchange: save, launch, check, move,
  // Keep, Undo, a restart).
  const reasons = ["link_down", "address_unavailable", "route_unavailable", "dns_unavailable", "clock_unusable", "source_unavailable",
    "source_invalid", "invalid_source", "unavailable", "invalid_profile", "no_adapter", "check_failed", "save_failed", "launch_failed",
    "move_failed", "not_kept", "undo_requested", "interrupted"];
  for (const locale of ["en", "ru", "es", "de", "fr"]) {
    for (const code of reasons) {
      const html = text(render(createElement(NetworkChangeProgress, {
        change: change({ phase: "failed", error_code: code, detail: "SPINE ENGLISH DETAIL" }), secondsLeft: null, busy: "", error: "",
        unreachable: false, here: "192.168.1.23", onKeep: noop, onUndo: noop,
      }), locale));
      assert.doesNotMatch(html, /SPINE ENGLISH DETAIL/, `${locale} ${code}`);
    }
    const messages = catalogue(locale).hostNetwork;
    for (const code of ["busy", "update_pending", "pending", "unchanged", "not_ready", "app_work"]) assert.ok(messages.refused[code], `${locale} refused.${code}`);
    assert.ok(messages.problems.subnet_mismatch, `${locale} problems.subnet_mismatch`);
  }
  // A staged System update never clears by itself: its refusal says what to do, not "try again in a minute".
  assert.match(english.hostNetwork.refused.update_pending, /Install or cancel it first/);
  assert.doesNotMatch(english.hostNetwork.refused.busy, /Try again in a minute/);
  const source = readFileSync(new URL("../src/components/settings-shell/host-network-card.tsx", import.meta.url), "utf8");
  assert.match(source, /const REFUSED_CODES = new Set\(\["busy", "update_pending", "pending", "unchanged", "not_ready", "app_work"\]\);/);
});

test("Change is only for admins and only on a Spine that can do it", () => {
  assert.match(render(createElement(HostNetworkCard, { isAdmin: true, initial: STATUS })), />Change</);
  assert.doesNotMatch(render(createElement(HostNetworkCard, { isAdmin: false, initial: STATUS })), />Change</);
  const older = { ...STATUS, saved_ipv4: undefined, ipv4_prefix: undefined, ipv4_gateway: undefined, ipv4_dns: undefined };
  const html = render(createElement(HostNetworkCard, { isAdmin: true, initial: older }));
  assert.doesNotMatch(html, />Change</);
  assert.match(html, /192\.168\.1\.23/, "the card still shows what it showed before");
  // The card's own source treats a 404 or 405 from the change as an older Spine and hides Change.
  const source = readFileSync(new URL("../src/components/settings-shell/host-network-card.tsx", import.meta.url), "utf8");
  assert.match(source, /response\.status === 404 \|\| response\.status === 405[\s\S]*setUnsupported\(true\)/);
  assert.match(source, /const canChange = isAdmin && Boolean\(status\?\.saved_ipv4\) && !unsupported && !running;/);
  assert.match(source, /\{isAdmin && \(\s*<ChangeSheet/);
});

test("every Settings page shows one line while a change waits for Keep", () => {
  const waiting = change({ phase: "waiting_keep", keep_by: "2026-12-13T12:01:05Z" });
  const html = render(createElement(NetworkKeepNotice, { change: waiting, boxNow: Date.parse(NOW) }));
  assert.match(html, /href="\/settings\/system\/machine#network"/);
  assert.match(text(html), /^Keep the new network setting \(1:05\)$/);
  for (const phase of ["moving", "kept", "undone", "failed"] as const) {
    assert.equal(render(createElement(NetworkKeepNotice, { change: change({ phase }), boxNow: Date.parse(NOW) })), "");
  }
  assert.equal(render(createElement(NetworkKeepNotice, { change: undefined, boxNow: 0 })), "");
  const shell = readFileSync(new URL("../src/components/settings-shell/settings-shell.tsx", import.meta.url), "utf8");
  assert.match(shell, /<NetworkKeepLine isAdmin=\{isAdmin\} pathname=\{pathname\} \/>\s*\{children\}/);
});

test("the Screen card: the choices, the value in force and the line about the box's keys", () => {
  const html = render(createElement(ScreenOffCard, { initial: 10 }));
  assert.match(text(html), /Turn the box's screen off after/);
  for (const choice of ["Never", "1 minute", "5 minutes", "10 minutes", "30 minutes", "60 minutes"]) assert.match(html, new RegExp(`>${choice}</option>`));
  assert.match(html, /<option value="10" selected="">10 minutes<\/option>/);
  assert.match(text(html), /Any key on the box's keyboard turns it back on, and S at the box turns it off at once\. It stays on while YouEye installs or needs attention\./);
  assert.match(render(createElement(ScreenOffCard, { initial: 0 })), /<option value="0" selected="">Never<\/option>/);
  assert.equal(render(createElement(ScreenOffCard, { initial: null })), "", "an older Spine: no card");
  assert.match(render(createElement(ScreenOffCard, { initial: 5 }), "de"), />5 Minuten</);
  const page = readFileSync(new URL("../src/app/settings/(shell)/system/machine/page.tsx", import.meta.url), "utf8");
  assert.match(page, /<ConsoleAccessCard \/>\s*<ScreenOffCard \/>/);
  assert.match(english.systemPages.machine.description, /screen turns off/);
});

test("Wi-Fi controls require an admin and a capable System. Keep warns about a wired fallback", () => {
  const wireless = { ...STATUS, wifi_supported: true, kind: "wifi" as const, ssid: "Garden <guest>" };
  const card = (isAdmin: boolean, initial: HostNetworkView) => render(createElement(HostNetworkCard, { isAdmin, initial }));
  assert.match(card(true, wireless), /Garden &lt;guest&gt;/);
  assert.match(card(true, wireless), /Join Wi-Fi/);
  assert.doesNotMatch(card(false, wireless), /Join Wi-Fi/);
  assert.doesNotMatch(card(true, STATUS), /Join Wi-Fi/);
  const pending = change({ wifi: true, phase: "waiting_keep", keep_by: "2026-12-13T12:05:00Z" });
  assert.match(card(true, { ...wireless, change: pending }), /Keep the cable connected/);
  assert.doesNotMatch(card(true, { ...wireless, change: { ...pending, wifi_both_slots: true } }), /Keep the cable connected/);
  assert.equal(draftFrom(wireless).gateway, "");
});

test("Wi-Fi scans and changes use the admin and CSRF gates before contacting Spine", () => {
  for (const [path, method] of [["scan/", "POST"], ["", "PUT"]]) {
    const source = readFileSync(new URL("../src/app/api/appliance/network/" + path + "route.ts", import.meta.url), "utf8");
    const handler = source.slice(source.indexOf("async function " + method));
    assert.match(handler, /!session\?\.isAdmin[\s\S]+!\(await verifyCSRFToken[\s\S]+spineClient\.(scanHostWiFi|joinHostWiFi)/);
    assert.doesNotMatch(handler, /console\.|JSON\.stringify\(body/);
  }
});

test("scan and join reject non-admin and invalid CSRF requests and never echo the password", async () => {
  let admin = false, csrf = false, supported = false;
  let calls = 0;
  const load = (path: string) => loadSource("app/api/appliance/network/" + path + "route.ts", (name) => {
    if (name === "next/server") return { NextResponse: Response };
    if (name === "@/lib/auth") return { getSession: async () => ({ isAdmin: admin }), verifyCSRFToken: async () => csrf };
    if (name === "@/lib/spine/client") return { spineClient: {
      getHostNetworkStatus: async () => ({ wifi_supported: supported }),
      scanHostWiFi: async () => { calls++; return { state: "no-networks" }; },
      joinHostWiFi: async (credentials: { password: string }) => {
        assert.equal(credentials.password, "fixture-only");
        calls++;
        return { change: change({ wifi: true }) };
      },
    } };
    return {};
  });
  const scan = load("scan/").POST, join = load("").PUT;
  const request = () => new Request("https://example.test", { method: "PUT", body: JSON.stringify({ wifi: { ssid: "Garden", password: "fixture-only" } }) });
  for (const action of [scan, join]) {
    admin = false;
    csrf = true;
    assert.equal((await action(request())).status, 403);
    admin = true;
    csrf = false;
    assert.equal((await action(request())).status, 403);
  }
  csrf = true;
  assert.equal((await join(request())).status, 409);
  assert.equal(calls, 0);
  supported = true;
  assert.equal((await scan(request())).status, 200);
  const response = await join(request());
  assert.equal(response.status, 202);
  assert.doesNotMatch(await response.text(), /fixture-only|password/);
  assert.equal(calls, 2);
});

const air = (...ssids: string[]): WiFiScan => ({ state: "ready", networks: ssids.map((ssid) => ({ ssid, security: "WPA2", signal: -50 })) });
const names = (picker: WiFiPicker) => picker.rows.map((row) => row.ssid);
const after = (...events: WiFiPickerEvent[]) => events.reduce(wifiPicker, EMPTY_PICKER);

test("the Wi-Fi list follows the rule of the installers", () => {
  type Case = { name: string; steps: { scan: WiFiScan; chosen?: WiFiNetwork; shown: string[] }[] };
  const cases: Case[] = JSON.parse(readFileSync(new URL("../../appliance/ordering/wifi/testdata/merge.json", import.meta.url), "utf8"));
  assert.ok(cases.length >= 8);
  for (const { name, steps } of cases) {
    let rows: WiFiRow[] = [];
    for (const [index, step] of steps.entries()) {
      rows = mergeNetworks(rows, step.scan, step.chosen);
      assert.deepEqual(rows.map((row) => `${row.ssid}/${row.security}/${row.signal}`), step.shown, `${name}, scan ${index + 1}`);
    }
  }
  const many = mergeNetworks([], air(...Array.from({ length: 80 }, (_, index) => `N${index}`)));
  assert.equal(many.length, 64);
  const list = readFileSync(new URL("../../appliance/ordering/wifi/list.go", import.meta.url), "utf8");
  assert.match(list, new RegExp(`ScanAgain = ${SCAN_AGAIN_MS / 1000} \\* time\\.Second`));
});

test("the choice stays on its network when the list changes", () => {
  const chosen = { ssid: "Garden", security: "WPA2", signal: -50 };
  let picker = after({ scan: air("Attic", "Garden") }, { choose: chosen });
  for (let scan = 0; scan < 5; scan++) picker = wifiPicker(picker, { scan: air("New", "Attic") });
  assert.deepEqual(names(picker), ["Attic", "Garden", "New"]);
  assert.equal(picker.chosen, chosen);
  assert.equal(wifiPicker(picker, { scan: { state: "busy" } }), picker);
  assert.equal(after({ choose: "hidden" }, { scan: air("Attic") }).chosen, "hidden");
});

test("the sheet says what it is doing only while no network is shown", () => {
  assert.equal(pickerText(EMPTY_PICKER), "looking");
  assert.equal(pickerText(after({ scan: { state: "busy" } })), "looking");
  assert.equal(pickerText(after({ scan: { state: "no-networks" } })), "noneYet");
  assert.equal(pickerText(after({ scan: { state: "no-networks" } }, { looking: false })), "none");
  assert.equal(pickerText(after({ scan: { state: "scan-failed" } })), "failed");
  assert.equal(pickerText(after({ scan: { state: "blocked" } })), "blocked");
  assert.equal(pickerText(after({ scan: { state: "no-radio" } })), "noRadio");
  assert.equal(pickerText(after({ scan: air("Attic") }, { scan: { state: "scan-failed" } })), null);
  assert.equal(pickerText(after({ scan: { state: "scan-failed" } }, { looking: false })), "stopped");
  assert.equal(pickerText(after({ scan: { state: "busy" } }, { looking: false })), "stopped", "nothing was ever looked for");
  assert.equal(pickerText(after({ scan: air("Attic") }, { scan: { state: "blocked" } })), "blocked", "the old networks are of no use");
  assert.deepEqual([-40, -60, -61, -72, -73].map(signalStrength), ["strong", "strong", "good", "good", "weak"]);
  for (const locale of ["en", "ru", "es", "de", "fr"]) {
    const words = catalogue(locale).hostNetwork;
    assert.deepEqual(Object.keys(words.look), Object.keys(english.hostNetwork.look));
    for (const gone of ["scan", "scanning", "scanState", "strength"]) assert.equal(words[gone], undefined);
    const html = render(createElement(WiFiForm, { busy: false, error: "", onApply: () => {}, onCancel: () => {} }), locale);
    assert.ok(text(html).includes(words.look.looking));
    assert.equal((html.match(/<button/g) ?? []).length, 2, "Cancel and Join only");
    assert.equal((html.match(/type="radio"/g) ?? []).length, 1, "a hidden network can be chosen at once");
    assert.doesNotMatch(html, /type="password"/);
  }
});

/** lookForWiFi over a clock of its own. */
function look(answer: () => WiFiScan | Promise<WiFiScan> = () => air("Attic")) {
  const seen = { scans: 0, held: false, looking: true, found: [] as WiFiScan[] };
  let time = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const settle = () => new Promise((done) => setImmediate(done));
  const loop = lookForWiFi({
    scan: async () => { seen.scans++; return answer(); },
    held: () => seen.held,
    onScan: (scan) => seen.found.push(scan),
    onLooking: (looking) => { seen.looking = looking; },
    now: () => time,
    setTimer: (run, ms) => { timers.set(++next, { at: time + ms, run }); return next; },
    clearTimer: (timer) => { timers.delete(timer as number); },
  });
  const pass = async (ms: number) => {
    await settle();
    const end = time + ms;
    for (;;) {
      const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      time = due[1].at;
      due[1].run();
      await settle();
    }
    time = end;
  };
  return { seen, loop, pass, timers };
}

test("networks are looked for on opening and again by themselves", async () => {
  const { seen, loop, pass, timers } = look();
  await pass(0);
  assert.equal(seen.scans, 1);
  await pass(SCAN_AGAIN_MS - 1);
  assert.equal(seen.scans, 1);
  await pass(1);
  assert.equal(seen.scans, 2);
  loop.stop();
  assert.equal(timers.size, 0);
  loop.wake();
  await pass(LOOK_FOR_MS);
  assert.equal(seen.scans, 2);
});

test("an answer after the sheet closed is dropped", async () => {
  const late = Promise.withResolvers<WiFiScan>();
  const { seen, loop, pass, timers } = look(() => late.promise);
  await pass(0);
  loop.stop();
  late.resolve(air("Attic"));
  await pass(SCAN_AGAIN_MS);
  assert.deepEqual([seen.scans, seen.found.length, timers.size], [1, 0, 0]);
});

test("no scan while a password is typed or the tab is hidden, and it goes on afterwards", async () => {
  const { seen, pass } = look();
  await pass(0);
  seen.held = true;
  await pass(SCAN_AGAIN_MS * 10);
  assert.equal(seen.scans, 1);
  seen.held = false;
  await pass(HELD_MS);
  assert.equal(seen.scans, 2);
});

test("while the box has no scan to spare it asks again soon", async () => {
  let busy = true;
  const { seen, pass } = look(() => (busy ? { state: "busy" } : air("Attic")));
  await pass(BUSY_MS);
  assert.equal(seen.scans, 2);
  busy = false;
  await pass(BUSY_MS + SCAN_AGAIN_MS - 1);
  assert.equal(seen.scans, 3);
});

test("it stops after five minutes and a click starts it again", async () => {
  const { seen, loop, pass, timers } = look();
  loop.wake();
  await pass(LOOK_FOR_MS);
  const scans = LOOK_FOR_MS / SCAN_AGAIN_MS;
  assert.deepEqual([seen.scans, seen.looking, timers.size], [scans, false, 0]);
  await pass(LOOK_FOR_MS);
  assert.equal(seen.scans, scans);
  loop.wake();
  loop.wake();
  await pass(0);
  assert.deepEqual([seen.scans, seen.looking], [scans + 1, true]);
  await pass(SCAN_AGAIN_MS);
  assert.equal(seen.scans, scans + 2);
});

test("the sheet looks only while it is open, and nothing is looked for while a change is sent", () => {
  const source = readFileSync(new URL("../src/components/settings-shell/host-network-card.tsx", import.meta.url), "utf8");
  const form = source.slice(source.indexOf("export function WiFiForm"));
  assert.match(form, /if \(busy\) return;\s+const look = lookForWiFi\(/);
  assert.match(form, /held: \(\) => document\.hidden \|\| isTyping\(name\.current\) \|\| isTyping\(password\.current\)/);
  assert.match(form, /return \(\) => \{\s+stop\(\);/);
});
