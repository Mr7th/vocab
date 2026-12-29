/* ==================== 论文仓库：从使用者自己的 GitHub 仓库读取 PDF ==================== */
/*
 * 仓库名、分支、密钥都由使用者在 ⚙ 设置里填写，只存在这台浏览器的 localStorage，
 * 不写进代码，也不进同步 Gist。没填时本模块什么都不做。
 * 本模块只读仓库，从不写入。
 *
 * 接口（docs.github.com/en/rest/repos/contents、/en/rest/git/trees）：
 *   文件内容用 raw 媒体类型，官方支持 1–100 MB；默认的 JSON 格式只支持 1 MB 以内。
 *   文件列表用 git/trees?recursive=1，上限 10 万项 / 7 MB，超出时 truncated = true。
 */
const PaperRepo = (function () {
  const CONFIG_KEY = "fsi_papers_repo";
  const API = "https://api.github.com/repos/";
  const MIN_PREFIX_LEN = 30; // 文件名被截短时，至少这么长才拿来和标题开头比对

  // ---------- 设置 ----------
  function getConfig() {
    try {
      const c = JSON.parse(localStorage.getItem(CONFIG_KEY) || "null");
      return c && c.repo && c.token ? c : null;
    } catch (e) { return null; }
  }
  function saveConfig(c) {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ repo: c.repo, branch: c.branch, token: c.token }));
  }
  function clearConfig() { localStorage.removeItem(CONFIG_KEY); }
  function isConfigured() { return !!getConfig(); }

  // 接受 "用户名/仓库名" 或完整网址
  function parseRepo(text) {
    const s = (text || "").trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/\/+$/, "").replace(/\.git$/i, "");
    return /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(s) ? s : null;
  }

  // ---------- 请求 ----------
  // code: auth | forbidden | rate | notfound | nofile | empty | network | badfile | http
  function repoError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  async function request(cfg, path, accept) {
    let r;
    try {
      r = await fetch(API + cfg.repo + path, {
        headers: { "Authorization": "Bearer " + cfg.token, "Accept": accept || "application/vnd.github+json" },
        cache: "no-store"
      });
    } catch (e) {
      throw repoError("network", "连不上 GitHub，请检查网络");
    }
    if (r.ok) return r;
    if (r.status === 401) throw repoError("auth", "论文仓库的密钥无效或已过期");
    if (r.status === 429 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0")) {
      throw repoError("rate", "GitHub 请求太频繁，请稍后再试");
    }
    if (r.status === 403) throw repoError("forbidden", "密钥没有读取这个仓库文件的权限（需要 Contents: Read-only）");
    if (r.status === 404) throw repoError("notfound", "找不到，或密钥没有权限");
    if (r.status === 409) throw repoError("empty", "仓库还是空的");
    throw repoError("http", "GitHub 返回错误 " + r.status);
  }

  async function getRepoInfo(cfg) {
    try {
      return await (await request(cfg, "")).json();
    } catch (e) {
      // GitHub 对没有权限的私有仓库也返回 404
      if (e.code === "notfound") throw repoError("notfound", "找不到仓库 " + cfg.repo + "：名字不对，或密钥没有选中这个仓库");
      throw e;
    }
  }

  // 返回仓库里所有 PDF：[{ path, size, sha }]
  async function listPdfs(cfg) {
    cfg = cfg || getConfig();
    let tree;
    try {
      tree = await (await request(cfg, "/git/trees/" + encodeURIComponent(cfg.branch) + "?recursive=1")).json();
    } catch (e) {
      if (e.code === "notfound") throw repoError("notfound", "仓库里没有分支 " + cfg.branch);
      throw e;
    }
    const files = (tree.tree || [])
      .filter(f => f.type === "blob" && /\.pdf$/i.test(f.path))
      .map(f => ({ path: f.path, size: f.size, sha: f.sha }));
    files.truncated = !!tree.truncated;
    return files;
  }

  // 保存前先检查：仓库能访问、分支存在、能读文件
  async function check(cfg) {
    const info = await getRepoInfo(cfg);
    const full = { repo: cfg.repo, token: cfg.token, branch: cfg.branch || info.default_branch };
    let files = [];
    try { files = await listPdfs(full); } catch (e) { if (e.code !== "empty") throw e; }
    return { config: full, isPrivate: !!info.private, files: files };
  }

  // ---------- 读取 PDF ----------
  async function fetchPdf(path) {
    const cfg = getConfig();
    if (!cfg) throw repoError("notconfigured", "还没有设置论文仓库");
    const url = "/contents/" + path.split("/").map(encodeURIComponent).join("/") + "?ref=" + encodeURIComponent(cfg.branch);
    let resp;
    try {
      resp = await request(cfg, url, "application/vnd.github.raw+json");
    } catch (e) {
      if (e.code !== "notfound") throw e;
      await getRepoInfo(cfg); // 仓库本身打不开时，这里会抛出更准确的原因
      throw repoError("nofile", "仓库里没有这个文件：" + path);
    }
    let buf;
    try { buf = await resp.arrayBuffer(); } catch (e) { throw repoError("network", "下载中断，请重试"); }
    // PDF 规范允许 %PDF 出现在前 1024 字节内
    const head = new TextDecoder("latin1").decode(new Uint8Array(buf, 0, Math.min(1024, buf.byteLength)));
    if (head.indexOf("%PDF") < 0) {
      throw repoError("badfile", head.startsWith("version https://git-lfs")
        ? "这个文件用 Git LFS 存放，网页读不了" : "仓库里的这个文件不是有效的 PDF：" + path);
    }
    return new Blob([buf], { type: "application/pdf" });
  }

  // ---------- 论文和文件的对应 ----------
  function normalize(s) {
    return (s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  }

  // 目录里的标题和文件名是否一致。文件名可带 "年份_" 前缀，也可能被截短。
  function nameMatches(paper, path) {
    let base = path.split("/").pop().replace(/\.pdf$/i, "");
    const title = normalize(paper.title);
    if (!title) return false;
    if (normalize(base) === title) return true;
    const y = base.match(/^(\d{4})[_\s-]+(.+)$/);
    if (y) {
      if (paper.year && String(paper.year) !== y[1]) return false;
      base = y[2];
    }
    const name = normalize(base);
    return name === title || (name.length >= MIN_PREFIX_LEN && title.startsWith(name));
  }

  // 从文件名猜标题、作者、年份。认得 "作者_年份_标题" 和 "年份_标题"，其余整个当标题。
  function describeFile(path) {
    const base = path.split("/").pop().replace(/\.pdf$/i, "").normalize("NFC");
    const clean = s => s.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
    let m = base.match(/^(\p{L}[\p{L}'-]*)_((?:19|20)\d{2})_(.+)$/u);
    if (m) return { title: clean(m[3]), authors: m[1], year: parseInt(m[2]) };
    m = base.match(/^((?:19|20)\d{2})[_\s-]+(.+)$/);
    if (m) return { title: clean(m[2]), authors: "", year: parseInt(m[1]) };
    return { title: clean(base), authors: "", year: null };
  }

  // 目录里有没有看起来是同一篇的论文（可能是另一个版本）。只用来提醒，由使用者决定。
  function findSimilar(papers, path) {
    const words = s => new Set((s || "").normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 3));
    const f = describeFile(path), fw = words(f.title);
    return papers.find(p => {
      if (nameMatches(p, path)) return true;
      if (f.year && p.year && Math.abs(f.year - p.year) > 1) return false;
      const pw = words(p.title), small = Math.min(fw.size, pw.size);
      if (small < 2) return false;
      return [...fw].filter(w => pw.has(w)).length / small >= 0.6;
    }) || null;
  }

  // size: { exact } 是 PDF 字节数，{ b64 } 是 base64 后的长度（只能定到 3 字节以内）
  function sizeMatches(size, fileSize) {
    if (size.exact) return fileSize === size.exact;
    return Math.ceil(fileSize / 3) * 4 === size.b64;
  }

  /**
   * 纯计算，不改动传入的数据。
   * 只有唯一对得上才算 matched；有歧义、大小与名字矛盾的都进 review，由使用者决定。
   * sizes: { paperId: { exact } | { b64 } }
   */
  function matchPapers(papers, files, sizes) {
    // 内容相同的文件（sha 相同）算同一个，取路径最短的那份
    const bySha = {};
    files.forEach(f => {
      const g = bySha[f.sha] || (bySha[f.sha] = { sha: f.sha, size: f.size, path: f.path, copies: [] });
      g.copies.push(f.path);
      if (f.path.length < g.path.length || (f.path.length === g.path.length && f.path < g.path)) g.path = f.path;
    });
    const groups = Object.values(bySha);
    const shaByPath = {};
    files.forEach(f => { shaByPath[f.path] = f.sha; });

    const result = { matched: [], kept: [], review: [], noPdf: [], unusedFiles: [] };
    const proposals = [];
    papers.forEach(p => {
      if (p.repoPath && shaByPath[p.repoPath]) { result.kept.push(p.id); return; }
      const size = sizes[p.id];
      const byName = groups.filter(f => f.copies.some(c => nameMatches(p, c)));
      const bySize = size ? groups.filter(f => sizeMatches(size, f.size)) : [];
      const both = bySize.filter(f => byName.includes(f));
      let pick = null, by = "", reason = "";
      if (bySize.length === 1) { pick = bySize[0]; by = "size"; }
      else if (both.length === 1) { pick = both[0]; by = "size+name"; }
      else if (bySize.length > 1) reason = "有几个文件大小相同";
      else if (size) reason = byName.length ? "名字相同，但大小不一样" : "仓库里没有大小相同的文件";
      else if (p.repoPath === "") reason = "之前清除过对应关系";
      else if (byName.length === 1) { pick = byName[0]; by = "name"; }
      else reason = byName.length ? "有几个文件名字相同" : "没有找到同名文件";

      const candidates = [...new Set([...bySize, ...byName])].map(f => f.path);
      if (pick) proposals.push({ id: p.id, path: pick.path, sha: pick.sha, by: by });
      else if (p.hasPdf || p.pdfGistId || p.repoPath || candidates.length) result.review.push({ id: p.id, reason: reason, candidates: candidates });
      else result.noPdf.push(p.id);
    });

    // 一个文件只能对应一篇；被多篇同时认领的交给使用者
    const claims = {};
    papers.forEach(p => { const s = p.repoPath && shaByPath[p.repoPath]; if (s) claims[s] = (claims[s] || 0) + 1; });
    proposals.forEach(x => { claims[x.sha] = (claims[x.sha] || 0) + 1; });
    proposals.forEach(x => {
      if (claims[x.sha] === 1) result.matched.push({ id: x.id, path: x.path, by: x.by });
      else result.review.push({ id: x.id, reason: "有几篇论文对应同一个文件", candidates: [x.path] });
    });
    result.unusedFiles = groups.filter(f => !claims[f.sha]).map(f => f.path).sort();
    return result;
  }

  // ---------- 设置界面 ----------
  // hooks: { runMatch() -> { result, titles, similar, notes }, assign(id, path), addFiles(paths) -> 加入的篇数 }
  let hooks = {};
  function init(h) { hooks = h || {}; }

  function el(tag, props, children) {
    const n = document.createElement(tag);
    Object.assign(n, props || {});
    (children || []).forEach(c => n.appendChild(c));
    return n;
  }

  function renderSettings() {
    const box = document.getElementById("paperRepoSettings");
    if (!box) return;
    const cfg = getConfig();
    box.textContent = "";
    box.appendChild(el("h3", { textContent: "📂 论文仓库（可选）" }));
    box.appendChild(el("p", {
      className: "paper-repo-hint",
      textContent: cfg
        ? "已连接 " + cfg.repo + "（分支 " + cfg.branch + "）。打开论文时先读仓库，读不到再用原来的 Gist。"
        : "把 PDF 放在自己的 GitHub 私有仓库里，阅读器就能直接打开。不填也能正常使用。"
    }));

    const repo = el("input", { id: "prRepo", placeholder: "用户名/仓库名", value: cfg ? cfg.repo : "", autocomplete: "off", spellcheck: false });
    const branch = el("input", { id: "prBranch", placeholder: "留空 = 默认分支", value: cfg ? cfg.branch : "", autocomplete: "off", spellcheck: false });
    const token = el("input", { id: "prToken", type: "password", placeholder: cfg ? "已保存，留空表示不更换" : "github_pat_…", autocomplete: "new-password" });
    [["仓库", repo], ["分支", branch], ["密钥", token]].forEach(([t, input]) => {
      box.appendChild(el("div", { className: "field" }, [el("label", { textContent: t, htmlFor: input.id }), input]));
    });
    const link = el("a", { href: "https://github.com/settings/personal-access-tokens/new", target: "_blank", rel: "noopener", textContent: "在 GitHub 生成密钥" });
    const how = el("p", { className: "paper-repo-hint" }, [link]);
    how.appendChild(document.createTextNode("：Repository access 选 Only select repositories，只勾论文仓库；Permissions 里把 Contents 设为 Read-only。密钥只存在这台浏览器里，不会同步。"));
    box.appendChild(how);

    const err = el("div", { className: "err", id: "prError" });
    const status = el("div", { className: "paper-repo-hint", id: "prStatus" });
    const saveBtn = el("button", { className: "btn primary", id: "prSave", textContent: "测试并保存" });
    saveBtn.onclick = () => submitSettings(saveBtn, err);
    const buttons = [saveBtn];
    if (cfg) {
      const matchBtn = el("button", { className: "btn", id: "prMatch", textContent: "对应论文和文件" });
      matchBtn.onclick = () => submitMatch(matchBtn, err, status);
      const clearBtn = el("button", { className: "btn danger", id: "prClear", textContent: "移除" });
      clearBtn.onclick = () => {
        if (!confirm("移除论文仓库设置？论文、笔记和对应关系都会保留。")) return;
        clearConfig(); renderSettings(); showToast("已移除论文仓库设置");
      };
      buttons.push(matchBtn, clearBtn);
    }
    box.appendChild(err);
    box.appendChild(el("div", { className: "paper-repo-buttons" }, buttons));
    box.appendChild(status);
    box.appendChild(el("div", { id: "prReview", className: "paper-repo-review" }));
    box.appendChild(el("div", { id: "prUnused" }));
  }

  function showError(err, msg) { err.textContent = msg; err.style.display = msg ? "block" : "none"; }

  async function submitSettings(btn, err) {
    const old = getConfig();
    const repo = parseRepo(document.getElementById("prRepo").value);
    const token = document.getElementById("prToken").value.trim() || (old ? old.token : "");
    const branch = document.getElementById("prBranch").value.trim();
    if (!repo) return showError(err, "仓库请填成 用户名/仓库名");
    if (!token) return showError(err, "请填写密钥");
    showError(err, "");
    btn.disabled = true; btn.textContent = "测试中…";
    try {
      const r = await check({ repo: repo, branch: branch, token: token });
      saveConfig(r.config);
      renderSettings();
      document.getElementById("prStatus").textContent =
        "✅ 连接成功，仓库里有 " + r.files.length + " 个 PDF。" + (r.isPrivate ? "" : "⚠ 这个仓库是公开的，任何人都能下载里面的论文。");
    } catch (e) {
      showError(err, "没有保存：" + e.message); // 失败时保留原来的设置
      btn.disabled = false; btn.textContent = "测试并保存";
    }
  }

  async function submitMatch(btn, err, status) {
    showError(err, "");
    btn.disabled = true; btn.textContent = "对应中…";
    try {
      const m = await hooks.runMatch();
      const r = m.result;
      status.textContent = "新对应 " + r.matched.length + " 篇，之前已对应 " + r.kept.length + " 篇，对不上 " + r.review.length + " 篇" +
        (r.noPdf.length ? "，本来就没有 PDF 的 " + r.noPdf.length + " 篇" : "") +
        "。仓库里有 " + r.unusedFiles.length + " 个文件不在论文目录里。" + (m.notes || []).join("");
      renderReview(r, m.titles);
      renderUnused(r.unusedFiles, m.similar);
    } catch (e) {
      showError(err, e.message);
    }
    btn.disabled = false; btn.textContent = "对应论文和文件";
  }

  // 对不上的逐条列出，由使用者自己选
  function renderReview(result, titles) {
    const box = document.getElementById("prReview");
    if (!box) return;
    box.textContent = "";
    result.review.forEach(item => {
      const select = el("select");
      select.appendChild(el("option", { value: "", textContent: "不对应" }));
      const others = result.unusedFiles.filter(f => !item.candidates.includes(f));
      [["可能是", item.candidates], ["其他文件", others]].forEach(([label, list]) => {
        if (!list.length) return;
        select.appendChild(el("optgroup", { label: label }, list.map(f => el("option", { value: f, textContent: f }))));
      });
      const row = el("div", { className: "paper-repo-row" });
      row.dataset.paperId = item.id;
      const ok = el("button", { className: "btn", textContent: "确认" });
      ok.onclick = () => {
        if (!select.value) return;
        hooks.assign(item.id, select.value);
        row.remove();
      };
      row.appendChild(el("div", { className: "paper-repo-title", textContent: titles[item.id] || item.id }));
      row.appendChild(el("div", { className: "paper-repo-hint", textContent: item.reason }));
      row.appendChild(el("div", { className: "paper-repo-pick" }, [select, ok]));
      box.appendChild(row);
    });
  }

  // 仓库里有、目录里没有的文件，勾选后加入目录
  function renderUnused(files, similar) {
    const box = document.getElementById("prUnused");
    if (!box) return;
    box.textContent = "";
    if (!files.length) return;
    const checks = [];
    const list = el("div", { className: "paper-repo-review" }, files.map(path => {
      const check = el("input", { type: "checkbox", value: path, checked: !similar[path] });
      checks.push(check);
      const text = el("span", {}, [el("span", { className: "paper-repo-title", textContent: path })]);
      if (similar[path]) text.appendChild(el("span", { className: "paper-repo-hint", textContent: "目录里可能已有：" + similar[path] }));
      return el("label", { className: "paper-repo-row paper-repo-check" }, [check, text]);
    }));
    const add = el("button", { className: "btn primary", id: "prAdd" });
    const update = () => {
      const n = checks.filter(c => c.checked).length;
      add.textContent = "加入选中的 " + n + " 篇";
      add.disabled = !n;
    };
    list.onchange = update;
    add.onclick = () => {
      const picked = checks.filter(c => c.checked).map(c => c.value);
      const n = hooks.addFiles(picked);
      renderUnused(files.filter(f => !picked.includes(f)), similar);
      showToast("✅ 已加入 " + n + " 篇");
    };
    update();
    box.appendChild(el("p", { className: "paper-repo-hint", textContent: "这些文件还不在论文目录里。勾选后加入，标题先按文件名填，之后可以编辑。" }));
    box.appendChild(list);
    box.appendChild(el("div", { className: "paper-repo-buttons" }, [add]));
  }

  return { describeFile, findSimilar, init, getConfig, isConfigured, parseRepo, check, listPdfs, fetchPdf, matchPapers, renderSettings };
})();
