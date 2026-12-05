#!/usr/bin/env node
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(ROOT, "config.json");
const REWRITE_PATH = path.join(ROOT, "rewrite_remote.conf");
const MITM_EXTRA_PATH = path.join(ROOT, "mitm_extra.conf");

function normalizeSectionName(name) {
  return name.trim().toLowerCase();
}

// Parse INI-like Quantumult X profiles by section, preserving section body text.

function parseProfile(text) {
  // Remove BOM and normalize line endings.
  let source = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");

  // Remove an embedded JavaScript footer, if present.
  // The footer starts with a long asterisk closing marker.
  const footerPattern = /^\s*\*{10,}\/\s*$/m;
  const footerMatch = footerPattern.exec(source);

  if (footerMatch) {
    source = source.slice(0, footerMatch.index);
  }

  const lines = source.split("\n");
  const preamble = [];
  const sections = new Map();
  let current = null;

  for (const line of lines) {
    const match = line.match(/^\s*\[([^\]]+)\]\s*$/);

    if (match) {
      current = normalizeSectionName(match[1]);

      if (!sections.has(current)) {
        sections.set(current, []);
      }

      continue;
    }

    if (current === null) {
      preamble.push(line);
    } else {
      sections.get(current).push(line);
    }
  }

  return { preamble, sections };
}


function sectionText(parsed, name) {
  const lines = parsed.sections.get(normalizeSectionName(name));
  return lines ? lines.join("\n").trim() : null;
}


function renderProfile(preamble, sections) {
  const output = [];
  const pre = (preamble || []).join("\n").trim();

  if (pre) output.push(pre);

  for (const [name, body] of sections) {
    output.push(`[${name}]`);

    let value = "";

    if (Array.isArray(body)) {
      value = body.join("\n").trim();
    } else if (typeof body === "string") {
      value = body.trim();
    } else if (body != null) {
      throw new TypeError(
        `Section [${name}] body must be a string or array`
      );
    }

    if (value) output.push(value);
  }

  return output.join("\n\n").trim() + "\n";
}


function uniqueLines(lines) {
  const seen = new Set();
  const result = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const key = line.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(line);
    }
  }
  return result;
}

function parseHostnameValues(body) {
  if (!body) return [];
  const result = [];
  for (const line of body.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, "").trim();
    const match = clean.match(/^hostname\s*=\s*(.*)$/i);
    if (!match) continue;

    let value = match[1].trim();
    value = value.replace(/^%APPEND%\s*/i, "");
    value = value.replace(/^%.*?%\s*/, "");
    for (const item of value.split(/[,\s]+/)) {
      const host = item.trim().replace(/^[*]/, "");
      if (host && /^[a-z0-9.-]+$/i.test(host) && host.includes(".")) {
        result.push(host.toLowerCase());
      }
    }
  }
  return result;
}

function parseRewriteUrls(rewriteText) {
  const urls = [];
  for (const line of rewriteText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const enabled = !/(?:^|,)\s*enabled\s*=\s*false\s*(?:,|$)/i.test(trimmed);
    if (!enabled) continue;
    const url = trimmed.split(",")[0].trim();
    if (/^https?:\/\//i.test(url)) urls.push(url);
  }
  return [...new Set(urls)];
}

async function fetchText(url, label, timeoutMs) {
  console.log(`Fetching ${label}: ${url}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "QX-Auto-Builder/1.0" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.text();
    if (body.length < 50 || !body.includes("[")) {
      throw new Error("返回内容不像有效的 Quantumult X 配置");
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOptionalMitm(url, timeoutMs) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 15000));
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "QX-Auto-Builder/1.0" },
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    console.warn(`WARN: 无法读取重写模块的 MITM 信息：${url} (${error.message})`);
    return "";
  }
}

function safeMitmBody(sourceBodies, extraText) {
  const optionLines = [];
  const hosts = [];

  for (const body of sourceBodies) {
    if (!body) continue;
    for (const line of body.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#") || clean.startsWith(";")) continue;
      if (/^hostname\s*=/i.test(clean)) {
        hosts.push(...parseHostnameValues(clean));
      } else if (!/^(p12|passphrase)\s*=/i.test(clean)) {
        optionLines.push(clean);
      }
    }
  }
  hosts.push(...parseHostnameValues(extraText));

  // Keep non-secret MITM options from the primary source only, deduplicated.
  const safeOptions = uniqueLines(optionLines);
  const uniqueHosts = [...new Set(hosts)];
  const output = [...safeOptions];
  if (uniqueHosts.length) output.push(`hostname = ${uniqueHosts.join(", ")}`);
  return output.join("\n");
}

async function main() {
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf8"));
  const timeoutMs = config.settings?.requestTimeoutMs || 30000;

  const upstreams = {};
  for (const [name, item] of Object.entries(config.upstreams || {})) {
    if (!item.enabled) continue;
    if (!item.url) throw new Error(`上游 ${name} 未设置 URL`);
    upstreams[name] = await fetchText(item.url, name, timeoutMs);
  }

  if (!upstreams.moyu || !upstreams.laoyou) {
    throw new Error("方案 B 需要同时启用 moyu 和 laoyou 两个上游");
  }

  const moyu = parseProfile(upstreams.moyu);
  const laoyou = parseProfile(upstreams.laoyou);
  const rewriteText = await fs.readFile(REWRITE_PATH, "utf8");
  const extraMitm = await fs.readFile(MITM_EXTRA_PATH, "utf8").catch(() => "");

  const sectionNames = new Set([
    ...moyu.sections.keys(),
    ...laoyou.sections.keys(),
    "rewrite_remote",
    "mitm"
  ]);

  const merged = new Map();
  const sourceMap = config.sectionSources || {};
  const special = new Set(["rewrite_remote", "mitm"]);

  for (const name of sectionNames) {
    if (name === "server_remote" && config.settings?.removeServerRemote !== false) {
      merged.set(name, []);
      continue;
    }
    if (name === "rewrite_remote") {
      merged.set(name, rewriteText.replace(/\r\n/g, "\n").trim().split("\n"));
      continue;
    }
    if (name === "mitm") continue;

    const source = sourceMap[name] || sourceMap.default || "moyu";
    const primary = source === "laoyou" ? laoyou : moyu;
    const fallback = source === "laoyou" ? moyu : laoyou;
    const body = sectionText(primary, name) ?? sectionText(fallback, name);
    if (body !== null) merged.set(name, body.split("\n"));
  }
  
  // ==========================================
  // Custom Bilibili policy and routing
  // ==========================================

  const biliPolicy =
    "static = 哔哩哔哩, direct, Global, HK Fast, TW Fast, JP Fast, SG Fast, img-url = https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/bilibili.png";

  const biliRule =
    "https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/QuantumultX/BiliBili/BiliBili.list, tag = 哔哩哔哩, force-policy = 哔哩哔哩, update-interval = 86400, opt-parser = false, enabled = true";

  // Add Bilibili policy only once.
  const policyLines = merged.get("policy") || [];

  if (!policyLines.some(line =>
    /^\s*static\s*=\s*哔哩哔哩\s*,/i.test(line)
  )) {
    policyLines.push("");
    policyLines.push("# 自定义哔哩哔哩策略");
    policyLines.push(biliPolicy);
  }

  merged.set("policy", policyLines);

  // Add Bilibili routing rule only once.
  const filterLines = merged.get("filter_remote") || [];

  if (!filterLines.some(line =>
    /force-policy\s*=\s*哔哩哔哩/i.test(line)
  )) {
    filterLines.push("");
    filterLines.push("# 哔哩哔哩分流");
    filterLines.push(biliRule);
  }

  merged.set("filter_remote", filterLines);


  const mitmBodies = [
    sectionText(moyu, "mitm"),
    sectionText(laoyou, "mitm")
  ];
  if (config.settings?.mergeMitmFromRemoteRewrites !== false) {
    const urls = parseRewriteUrls(rewriteText);
    for (const url of urls) {
      const moduleText = await fetchOptionalMitm(url, timeoutMs);
      const parsed = parseProfile(moduleText);
      const body = sectionText(parsed, "mitm");
      if (body) mitmBodies.push(body);
    }
  }

  const mitmBody = safeMitmBody(mitmBodies, extraMitm);
  merged.set("mitm", mitmBody ? mitmBody.split("\n") : []);

  // Keep the base profile preamble from Moyu; all sections are sourced dynamically.
  const output = renderProfile(moyu.preamble, merged);

// Prevent JavaScript source code from entering the QX profile.
if (/^\s*(?:const|let|var)\s+\w+\s*=/m.test(output)) {
  throw new Error("配置校验失败：检测到 JavaScript 代码混入");
}

if (/^\s*\*{10,}\/\s*$/m.test(output)) {
  throw new Error("配置校验失败：检测到异常代码结束标记");
}

if (!/\[general\]/i.test(output) || !/\[mitm\]/i.test(output)) {
  throw new Error("配置校验失败：缺少必要的配置 Section");
}
  const outputPath = path.resolve(ROOT, config.output || "dist/QuantumultX.conf");
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, output, "utf8");
  console.log(`构建完成：${path.relative(ROOT, outputPath)}`);
}

main().catch(error => {
  console.error(`构建失败：${error.stack || error.message}`);
  process.exit(1);
});
