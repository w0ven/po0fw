/*
 * po0 防火墙自动加白 · Egern 原生脚本
 *
 * Egern 的脚本运行模型与 Surge 系不同：入口是 `export default async function(ctx)`，
 * 且没有 $httpClient/$persistentStore/$notification/$done 等全局，只能用 ctx.* API。
 * 因此 Egern 不复用共享脚本 scripts/po0-firewall-whitelist.js，而是本独立文件。
 * 两者业务逻辑保持一致——改动加白/槽位/通知策略时请同步修改两份。
 *
 * 行为：POST https://<官方IP>/api/firewall/<token>/add[?slot=N]，把本机当前
 *   出口 IP 加白。token 走 URL 路径；服务端对已在白名单的 IP 幂等；写满 5 个后按
 *   写入时间 FIFO 淘汰（带 slot 的行永不淘汰）。token 来自模块参数 tokens
 *   （ctx.env.tokens），可带 @槽位 后缀（pgnfw_xxx@0）钉固定坑位。
 * 加白粒度为 C 段（/24）：服务端把 whitelist 条目和 currentIp 归一化成
 *   x.x.x.0/24 回显，同段换 IP 不产生新写入；匹配用 sameC24() 兼容混杂格式。
 */

// 主端点在前；每次重试按顺序轮换端点。两个 IP 都须在模块里配 DIRECT 规则，否则会把代理节点 IP 加白
const API_BASES = ["https://43.142.1.200/api/firewall/", "https://124.221.69.228/api/firewall/"]; // + <token> + "/add"
const STORE_PREFIX = "po0_fw_";
const HIST_WINDOW_MS = 24 * 3600 * 1000; // 📶 标记的记账窗口

// tokens 分隔符兼容 , ， | ; 、 空白；每段可带 @槽位 后缀
function parseTokens(raw) {
  let str = String(raw || "").trim();
  if (/^["'].*["']$/.test(str)) str = str.slice(1, -1).trim();
  return str
    .split(/[,，|;、\s]+/)
    .map(function (s) {
      return s.trim();
    })
    .filter(function (s) {
      return s.indexOf("pgnfw_") === 0;
    })
    .map(function (s) {
      const at = s.indexOf("@");
      if (at === -1) return { token: s, slot: null, invalidError: null };
      const tok = s.slice(0, at);
      const slotRaw = s.slice(at + 1);
      if (!/^\d+$/.test(slotRaw)) {
        return {
          token: tok,
          slot: null,
          invalidError: "槽位号 '@" + slotRaw + "' 无效（须为数字，如 @0）",
        };
      }
      return { token: tok, slot: parseInt(slotRaw, 10), invalidError: null };
    })
    .filter(function (item) {
      if (/[^\x20-\x7E]/.test(item.token)) return false;
      if (!/^pgnfw_[A-Za-z0-9_-]+$/.test(item.token) && !item.invalidError) {
        item.invalidError = "token 含非法字符";
      }
      return true;
    });
}

// WiFi 有 ssid 视为非蜂窝；否则若有蜂窝载波/制式则视为蜂窝（仅用于 📶 标记）
function onCellular(ctx) {
  try {
    const d = ctx.device || {};
    const onWifi = !!(d.wifi && d.wifi.ssid);
    const hasCell = !!(d.cellular && (d.cellular.carrier || d.cellular.radio));
    return !onWifi && hasCell;
  } catch (e) {
    return false;
  }
}

function readHistory(ctx, key) {
  let h;
  try {
    h = ctx.storage.getJSON(key) || [];
  } catch (e) {
    h = [];
  }
  if (!Array.isArray(h)) h = [];
  const cutoff = Date.now() - HIST_WINDOW_MS;
  return h.filter(function (e) {
    return e && e.ts > cutoff;
  });
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

// po0 API 偶发瞬时异常：返回裸 400（body 仅 "Error"）/ 5xx，几秒后同一
// token 即成功。请求幂等，重试安全。规范 JSON 错误（如 token 无效）不重试。
const HTTP_RETRY = 3;
const HTTP_RETRY_DELAY_MS = 1500;

function isRetryableServerError(status, text) {
  if (!status) return false;
  if (status >= 500 || status === 429) return true;
  if (status >= 200 && status < 300) return false;
  if (status === 403) return false; // 槽位冲突，重试无意义
  try {
    JSON.parse(text);
    return false; // 规范 JSON 错误 = 确定性失败
  } catch (e) {
    return true; // 非 JSON body（如裸 "Error"）= 服务端瞬时异常
  }
}

// ⚠️ Egern 的 ctx.http 在非 2xx 响应时会直接 throw（如
// "HTTP error! status: 403, body: ..."），不会把 resp 交回来。
// 必须从 error message 里把 status/body 解析出来，走统一处理，
// 否则 403 槽位冲突分支永远走不到，只会弹裸的 HTTP error。
async function httpPostOnce(ctx, url) {
  let text = "";
  let status = 0;
  try {
    const resp = await ctx.http.post(url, {
      headers: { "Content-Type": "application/json" },
      body: "",
      timeout: 15000,
    });
    status = resp.status;
    try {
      text = await resp.text();
    } catch (e) {}
  } catch (e) {
    const msg = String((e && e.message) || e);
    const m = msg.match(/status:\s*(\d{3})(?:\s*,\s*body:\s*([\s\S]*))?/i);
    if (m) {
      status = parseInt(m[1], 10);
      text = m[2] !== undefined ? m[2] : "";
    } else {
      // 真网络层失败（超时/握手失败/被拦截），没有 HTTP status
      return { netError: msg || "网络请求失败（超时 / 握手失败 / 被拦截）" };
    }
  }
  return { status: status, text: text };
}

async function apiCall(ctx, token, slot) {
  let path = encodeURIComponent(token) + "/add";
  if (slot !== null && slot !== undefined && slot !== "") {
    path += "?slot=" + encodeURIComponent(slot);
  }
  let r = null;
  let exhausted = false;
  for (let attempt = 1; attempt <= HTTP_RETRY; attempt++) {
    r = await httpPostOnce(ctx, API_BASES[(attempt - 1) % API_BASES.length] + path);
    if (!r.netError && !isRetryableServerError(r.status, r.text)) break;
    if (attempt < HTTP_RETRY) await sleep(HTTP_RETRY_DELAY_MS * attempt);
    else exhausted = true;
  }
  if (r.netError) return { error: r.netError + "（已重试 " + HTTP_RETRY + " 次）" };
  const status = r.status;
  const text = r.text;
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (e) {}
  // 带槽位写入且本机 IP 已占用别的槽位 → 服务端 403 冲突，需去 UI 删旧槽位
  if (status === 403) {
    return {
      error: "槽位冲突：本机 IP 已在其它槽位，请先去 UI 删除",
      conflict: true,
      currentIp: data && data.currentIp,
    };
  }
  let errStatus = status && (status < 200 || status >= 300) ? status : 0;
  if (!errStatus && data && typeof data.code === "number" && data.code >= 400) {
    errStatus = data.code;
  }
  if (errStatus) {
    const msg =
      (data && (data.message || data.error)) ||
      String(text || "").trim().slice(0, 80) ||
      "请求被拒绝";
    const retrySuffix = exhausted ? "（已重试 " + HTTP_RETRY + " 次）" : "";
    return { error: "HTTP " + errStatus + ": " + msg + retrySuffix };
  }
  if (!data || typeof data !== "object") {
    return { error: "响应异常: " + String(text).slice(0, 80) };
  }
  // 服务端按 C 段（/24）加白，whitelist 与 currentIp 都可能是 x.x.x.0/24
  // whitelist 元素为 {ip, slot} 对象：记下 ip→slot 再摊平成 IP 数组
  const raw = Array.isArray(data.whitelist) ? data.whitelist : [];
  data.slotOf = {};
  raw.forEach(function (e) {
    if (e && typeof e === "object" && e.slot !== null && e.slot !== undefined) {
      data.slotOf[e.ip] = e.slot;
    }
  });
  data.whitelist = raw.map(function (e) {
    return e && typeof e === "object" ? e.ip : e;
  });
  data.applied =
    data.enabled === true &&
    data.whitelist.some(function (ip) {
      return sameC24(ip, data.currentIp);
    });
  return data;
}

// 任一侧为 /24 段时按前三段比较，两侧均为精确 IP 时要求全等
function sameC24(a, b) {
  if (!a || !b) return false;
  a = String(a);
  b = String(b);
  if (a === b) return true;
  if (a.slice(-3) !== "/24" && b.slice(-3) !== "/24") return false;
  const pa = a.replace("/24", "").split(".");
  const pb = b.replace("/24", "").split(".");
  return (
    pa.length === 4 && pb.length === 4 && pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2]
  );
}

async function ensure(ctx, item, index, cellular) {
  const kvState = STORE_PREFIX + index;
  const kvHist = STORE_PREFIX + "hist_" + index;
  if (item.invalidError) {
    return { kvState: kvState, kvHist: kvHist, slot: item.slot, st: { error: item.invalidError } };
  }
  const st = await apiCall(ctx, item.token, item.slot);
  if (st.applied) {
    const hist = readHistory(ctx, kvHist);
    const last = hist.length ? hist[hist.length - 1] : null;
    if (!last || last.ip !== st.currentIp) {
      hist.push({ ip: st.currentIp, src: cellular ? "cell" : "fixed", ts: Date.now() });
      try {
        ctx.storage.setJSON(kvHist, hist.slice(-10));
      } catch (e) {}
    }
  }
  return { kvState: kvState, kvHist: kvHist, slot: item.slot, st: st };
}

function isCellIpInHistory(hist, ip) {
  for (let i = 0; i < hist.length; i++) {
    if (hist[i].src === "cell" && sameC24(hist[i].ip, ip)) return true;
  }
  return false;
}

// 每 token 一行：不含 token，只含白名单/坑位信息；钉住的槽位标 📌，蜂窝加的 IP 标 📶
function describe(ctx, index, c) {
  const st = c.st;
  const pin = c.slot !== null && c.slot !== undefined && c.slot !== "" ? " 📌" + c.slot : "";
  const head = "#" + (index + 1) + pin + " ";
  if (st.error) return head + "❌ " + st.error;
  if (st.enabled === false) return head + "⚠️ 防火墙未启用";
  const limit = st.limit || 5;
  const list = Array.isArray(st.whitelist) ? st.whitelist : [];
  if (!st.applied) return head + "❌ 加白未生效 " + list.length + "/" + limit;

  const hist = readHistory(ctx, c.kvHist);
  const slotOf = st.slotOf || {};
  const ips = list
    .map(function (ip) {
      const slotTag = slotOf[ip] !== undefined ? " 📌" + slotOf[ip] : "";
      const cellTag = isCellIpInHistory(hist, ip) ? " 📶" : "";
      return ip + slotTag + cellTag + (sameC24(ip, st.currentIp) ? " ←" : "");
    })
    .join("\n    ");
  return head + "✅ " + list.length + "/" + limit + "\n    " + ips;
}

export default async function (ctx) {
  try {
    const tokens = parseTokens(ctx.env && ctx.env.tokens);
    if (tokens.length === 0) {
      ctx.notify({
        title: "po0 防火墙加白",
        subtitle: "未配置 token",
        body: "模块参数 tokens 填入 pgnfw_ token，多个用英文逗号分割",
      });
      return;
    }

    const cellular = onCellular(ctx);
    const results = await Promise.all(
      tokens.map(function (t, i) {
        return ensure(ctx, t, i, cellular);
      })
    );

    let okCount = 0;
    let exitIp = "?";
    let changed = false;
    const lines = [];
    for (let i = 0; i < results.length; i++) {
      const st = results[i].st;
      if (st.applied) okCount++;
      if (st.currentIp) exitIp = st.currentIp;
      lines.push(describe(ctx, i, results[i]));

      const slotKey =
        results[i].slot !== null && results[i].slot !== undefined ? String(results[i].slot) : "-";
      const state = (st.currentIp || "?") + "|" + (st.applied ? "1" : "0") + "|" + slotKey;
      try {
        if (ctx.storage.get(results[i].kvState) !== state) {
          ctx.storage.set(results[i].kvState, state);
          changed = true;
        }
      } catch (e) {
        changed = true;
      }
    }

    const allOk = okCount === results.length;
    const title =
      "po0 加白 " + okCount + "/" + results.length + " · 出口 " + exitIp + (cellular ? " 📶" : "");
    // 成功态仅在出口 IP / 加白状态 / 槽位变化时通知；失败或未生效每次必弹，防止错误被静默吞掉
    if (changed || !allOk) {
      ctx.notify({ title: "po0 防火墙加白", subtitle: title, body: lines.join("\n") });
    }
  } catch (e) {
    const msg = String((e && e.message) || e);
    ctx.notify({ title: "po0 防火墙加白", subtitle: "脚本异常", body: msg });
  }
}
