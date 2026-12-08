import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadBranding, packageRoot, requireBranding, requireTools } from "./helpers.mjs";

const React = requireBranding("react");
const { renderToStaticMarkup } = requireTools("react-dom/server");
const b = loadBranding();
const h = React.createElement;
const locales = ["en", "ru", "es", "de", "fr"];
const args = (text) => [...text.matchAll(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g)].map((match) => match[1]).sort();
const escape = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
const translated = (locale, element) => renderToStaticMarkup(h(b.BrandingLocaleProvider, { locale }, element));
const noop = () => {};
const design = b.paint(structuredClone(b.defaultDesign), "title", b.palettes[0]);
design.name = 'Café <My Server> & "friends"';
design.icon = { ...design.icon, mode: "symbol", symbol: "cat" };

// Exercise real lettering paths, with the same pinned bytes used by the app.
for (const id of ["righteous", "spacegrotesk", "oswald"]) {
  const bytes = readFileSync(resolve(packageRoot, "../../ui/public/mytitle/fonts", `${id}.ttf`));
  b.registerFont(id, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

for (const locale of locales) {
  test(`${locale}: complete catalogs, placeholder parity and number formatting`, () => {
    const catalog = b.brandingCatalogs[locale];
    const english = b.brandingCatalogs.en;
    const t = b.createBrandingTranslator(locale);
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(english).sort());
    for (const [key, value] of Object.entries(catalog)) {
      assert.equal(typeof value, "string", key);
      assert.ok(value.trim(), key);
      assert.deepEqual(args(value), args(english[key]), `${locale}:${key}`);
      const values = Object.fromEntries(args(value).map((name) => [name, 1234]));
      assert.doesNotMatch(t(key, values), /\{[a-zA-Z]+\}/, key);
      assert.equal(value.replace(/\{[a-zA-Z][a-zA-Z0-9]*\}/g, "").includes("{"), false, key);
    }
    assert.ok(t("common.range", { start: 1, end: 48, total: 1512 }).includes(new Intl.NumberFormat(locale).format(1512)));
    assert.throws(() => t("common.use"), /Missing branding message argument/);
  });

  test(`${locale}: every design, creative and icon option has a catalog entry`, () => {
    const t = b.createBrandingTranslator(locale);
    const catalog = b.brandingCatalogs[locale];
    const key = (value) => assert.ok(Object.hasOwn(catalog, value), `${locale}:${value}`);
    for (const name of Object.keys(b.icons)) {
      key(`symbol.${name}`);
      assert.equal(b.symbolLabel(t, name), catalog[`symbol.${name}`]);
    }
    for (const [name] of b.palettes) {
      key(`palette.${name}`);
      assert.equal(b.paletteLabel(t, name), catalog[`palette.${name}`]);
    }
    for (const category of ["all", ...Object.keys(b.symbolGroups)]) key(`mark.category.${category}`);
    for (const [, labelKey] of b.effects) key(labelKey);
    for (const { labelKey } of b.titleStyles) key(labelKey);
    for (const { nameKey } of b.iconStyles) key(nameKey);
    for (const finish of b.designSchema.shape.icon.shape.finish.unwrap().options) key(`iconFinish.${finish}`);
    for (const shape of b.designSchema.shape.icon.shape.shape.options) key(`iconShape.${shape}`);
  });

  test(`${locale}: renders studio chrome, accessibility and dynamic labels without changing artwork`, () => {
    const before = JSON.stringify(design);
    const t = b.createBrandingTranslator(locale);
    // The studio shows one step at a time: the title, then the Icon studio.
    const props = { design, onChange: noop, onContinue: noop, onBack: noop };
    const html = translated(locale, h(b.TitleStudio, props)) + translated(locale, h(b.TitleStudio, { ...props, initialStage: "icon" }));
    for (const key of ["title.heading", "title.nameLabel", "title.identity.label", "title.identity.random",
      "title.colour.label", "title.colour.choose", "title.finish.label", "title.finish.browse",
      "title.keepHint", "title.next", "icon.heading", "icon.shuffle", "icon.keepHint", "icon.next",
      "icon.places", "icon.picture.label", "icon.shape.label", "icon.colour.label", "studio.back", "studio.undo"]) {
      assert.ok(html.includes(escape(t(key))), `${locale}:${key}`);
    }
    assert.ok(html.includes(escape(t("artwork.identityLabel", { name: design.name }))));
    assert.ok(html.includes(escape(t("artwork.iconLabel", { name: design.name }))));
    assert.ok(html.includes(escape(b.symbolLabel(t, design.icon.symbol))));
    assert.ok(html.includes(escape(b.paletteLabel(t, b.palettes[0][0]))));
    assert.ok(html.includes(escape(t("effect.flat"))));
    assert.ok(html.includes('value="' + escape(design.name) + '"'));
    assert.ok(html.includes("Righteous"));
    assert.ok(html.includes("data-title-art"));
    assert.equal(JSON.stringify(design), before);
    if (locale !== "en") {
      for (const key of ["title.heading", "icon.intro", "icon.next", "title.identity.random"]) {
        assert.ok(!html.includes(escape(b.brandingCatalogs.en[key])), `${locale}: leaked ${key}`);
      }
    }
  });

  test(`${locale}: font coverage warnings and error messages have translations`, () => {
    const t = b.createBrandingTranslator(locale);
    const html = translated(locale, h(b.Artwork, { design: { ...design, name: "🧪", icon: { ...design.icon, mode: "monogram", letters: "🧪" } }, view: "logo" }));
    assert.ok(html.includes(escape(t("artwork.titleFontError"))));
    assert.ok(html.includes(escape(t("artwork.initialsFontError"))));
    for (const key of ["artwork.loadError", "upload.typeError", "upload.sizeError", "upload.openError", "upload.dimensionsError", "upload.readError"]) {
      assert.ok(t(key));
      if (locale !== "en") assert.notEqual(t(key), b.brandingCatalogs.en[key], key);
    }
  });
}

test("regional/unknown locale selection and independent translators never share a person's locale", async () => {
  assert.equal(b.normalizeBrandingLocale(" RU_ru "), "ru");
  assert.equal(b.normalizeBrandingLocale("es-MX"), "es");
  assert.equal(b.normalizeBrandingLocale("fr-CA"), "fr");
  assert.equal(b.normalizeBrandingLocale("pt-BR"), "en");
  const results = await Promise.all(locales.map(async (locale) => {
    const t = b.createBrandingTranslator(locale);
    await Promise.resolve();
    return t("title.heading");
  }));
  assert.deepEqual(results, locales.map((locale) => b.brandingCatalogs[locale]["title.heading"]));
  function Probe() { return h("span", { lang: b.useBrandingLocale() }, b.useBrandingTranslations()("title.heading")); }
  const markup = renderToStaticMarkup(h(React.Fragment, null,
    h(b.BrandingLocaleProvider, { locale: "ru" }, h(Probe)),
    h(b.BrandingLocaleProvider, { locale: "de" }, h(Probe)),
    h(Probe),
  ));
  for (const locale of ["ru", "de", "en"]) assert.ok(markup.includes(`lang="${locale}">${escape(b.brandingCatalogs[locale]["title.heading"])}`));
});

test("user placeholders and SVG accessible metadata escape safely without changing geometry", () => {
  const name = '<img src=x onerror="bad()"> & {name}';
  const t = b.createBrandingTranslator("ru");
  assert.equal(t("artwork.iconLabel", { name }), `Значок: ${name}`);
  const metadata = (locale) => {
    const translate = b.createBrandingTranslator(locale);
    return { label: translate("artwork.iconLabel", { name }), title: translate("artwork.documentTitle", { name }) };
  };
  const en = b.renderSvg(design, "light", "icon", "test", false, false, metadata("en"));
  const ru = b.renderSvg(design, "light", "icon", "test", false, false, metadata("ru"));
  const geometry = (svg) => svg.replace(/aria-label="[^"]*"/, "").replace(/<title>.*?<\/title>/, "");
  assert.equal(geometry(en), geometry(ru));
  assert.ok(ru.includes("&lt;img"));
  assert.ok(!ru.includes("<img"));
});

test("exported artwork is titled with the name alone, saved or shown in any language", () => {
  const named = { ...design, name: "Maple House" };
  // A saved file (the box renders it without interface text) and the studio's own render.
  for (const svg of [
    b.renderSvg(named, "light", "title", "saved", false),
    b.renderSvg(named, "dark", "icon", "saved", false),
    ...locales.map((locale) => b.renderSvg(named, "light", "title", "test", false, false, {
      label: b.createBrandingTranslator(locale)("artwork.identityLabel", { name: named.name }),
      title: b.createBrandingTranslator(locale)("artwork.documentTitle", { name: named.name }),
    })),
  ]) {
    assert.equal(svg.match(/<title>(.*?)<\/title>/)?.[1], "Maple House");
  }
});

test("upload failures retain typed message keys, not frozen display strings", async () => {
  const image = { type: "image/png", size: 10 };
  const rejected = (code) => (error) => error instanceof b.ImageReadError && error.code === code;
  await assert.rejects(b.readImage({ type: "image/svg+xml", size: 1 }), rejected("upload.typeError"));
  await assert.rejects(b.readImage({ ...image, size: 2_000_001 }), rejected("upload.sizeError"));
  const previousBitmap = globalThis.createImageBitmap;
  const previousReader = globalThis.FileReader;
  try {
    globalThis.createImageBitmap = async () => { throw new Error("decoder detail"); };
    await assert.rejects(b.readImage(image), rejected("upload.openError"));
    let closed = false;
    globalThis.createImageBitmap = async () => ({ width: 4097, height: 2, close() { closed = true; } });
    await assert.rejects(b.readImage(image), rejected("upload.dimensionsError"));
    assert.equal(closed, true);
    globalThis.createImageBitmap = async () => ({ width: 2, height: 2, close() {} });
    globalThis.FileReader = class { readAsDataURL() { queueMicrotask(() => this.onerror()); } };
    await assert.rejects(b.readImage(image), rejected("upload.readError"));
    globalThis.FileReader = class { result = "data:image/png;base64,unchanged"; readAsDataURL() { queueMicrotask(() => this.onload()); } };
    assert.equal(await b.readImage(image), "data:image/png;base64,unchanged");
  } finally {
    globalThis.createImageBitmap = previousBitmap;
    globalThis.FileReader = previousReader;
  }
});

test("shared source audit has zero untranslated package entries, without any baseline", async () => {
  const { collectSourceLiterals } = await import("../../../shared/i18n-source-audit.mjs");
  const literals = collectSourceLiterals(resolve(packageRoot, "../../control-panel"), requireTools("typescript"));
  const shared = [...literals].filter(([id]) => JSON.parse(id)[0].includes("packages/branding/"));
  assert.deepEqual(shared, []);
});
