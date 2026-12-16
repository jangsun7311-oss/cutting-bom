"use strict";

const $ = (id) => document.getElementById(id);
const filters = $("filters");
const dialog = $("edit-dialog");
const number = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
const pageSize = 15;
const previewKey = "cutting-preview-adjustments-v1";
const statusLabel = { completed: "절단 완료", pending: "절단 대기" };
const state = {
  client: null, mode: "remote", user: null, role: null, view: "events",
  parts: [], events: [], partMap: new Map(), adjustments: new Map(), thumbnails: new Map(),
  partFilter: "", page: 0, rows: [], editing: null, loading: false, saving: false
};

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error("파일을 불러오지 못했습니다."));
    document.head.append(script);
  });
}

function gate(title, note, { login = false, retry = false } = {}) {
  $("dashboard").hidden = true;
  $("gate").hidden = false;
  $("gate-title").textContent = title;
  $("gate-note").textContent = note;
  $("login").hidden = !login;
  $("retry").hidden = !retry;
  $("reload").hidden = true;
  $("sign-out").hidden = !state.user;
  $("connection-label").textContent = state.user ? "Supabase 로그인됨" : "연결 대기";
}

async function allRows(table, columns, orderBy) {
  const rows = [];
  const limit = 500;
  let offset = 0;
  for (;;) {
    const { data, error } = await state.client.from(table).select(columns).order(orderBy).range(offset, offset + limit - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length === 0) return rows;
    offset += data.length;
  }
}

function display(parts, events, adjustments) {
  state.parts = parts;
  state.events = events;
  state.partMap = new Map(parts.map((part) => [part.id, part]));
  state.adjustments = new Map(adjustments.map((row) => [row.event_id, row]));
  const models = [...new Set(parts.map((part) => part.model).filter(Boolean))].sort((a,b) => a.localeCompare(b, "ko", { numeric: true }));
  const current = $("model").value;
  $("model").replaceChildren(new Option("전체 모델", ""), ...models.map((model) => new Option(model, model)));
  $("model").value = models.includes(current) ? current : "";
  $("gate").hidden = true;
  $("dashboard").hidden = false;
  $("reload").hidden = false;
  $("sign-out").hidden = !state.user;
  $("connection-label").textContent = state.mode === "preview" ? "로컬 미리보기" : "Supabase 연결됨";
  render();
}

function previewAdjustments() {
  try { return JSON.parse(localStorage.getItem(previewKey) || "[]"); }
  catch { return []; }
}

async function connect() {
  if (state.loading) return;
  state.loading = true;
  $("reload").disabled = true;
  try {
    const { supabaseUrl, publishableKey } = window.CUTTING_CONFIG;
    if (!supabaseUrl || !publishableKey) {
      if (location.protocol !== "file:") {
        gate("Supabase 연결 설정 필요", "프로젝트 URL과 공개 키를 설정하면 로그인할 수 있습니다.");
        return;
      }
      state.mode = "preview";
      state.role = "editor";
      if (!window.CUTTING_PREVIEW) await loadScript("local-data/preview-data.js");
      const { parts, events } = window.CUTTING_PREVIEW;
      state.thumbnails = new Map(parts.map((part) => [part.id, part.thumbnail]));
      display(parts, events, previewAdjustments());
      return;
    }
    if (!state.client) {
      if (!window.supabase) await loadScript("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js");
      state.client = window.supabase.createClient(supabaseUrl, publishableKey);
    }
    const session = await state.client.auth.getSession();
    if (session.error) throw session.error;
    state.user = session.data.session?.user ?? null;
    if (!state.user) {
      gate("절단 네스팅 로그인", "관리자가 등록한 계정으로 로그인하세요.", { login: true });
      return;
    }
    const membership = await state.client.from("cutting_members").select("role").eq("user_id", state.user.id).maybeSingle();
    if (membership.error) throw membership.error;
    if (!membership.data) {
      gate("품목 조회 권한이 필요합니다", "관리자가 이 계정에 조회 또는 편집 권한을 부여하면 사용할 수 있습니다.", { retry: true });
      return;
    }
    state.role = membership.data.role;
    const [parts, events, adjustments] = await Promise.all([
      allRows("cutting_parts", "id,source_row,model,assembly,part_no,name,category,material,thickness", "id"),
      allRows("cutting_events", "*", "id"),
      allRows("cutting_adjustments", "*", "event_id")
    ]);
    parts.sort((a,b) => a.source_row - b.source_row);
    display(parts, events, adjustments);
  } catch (error) {
    console.error(error);
    gate("데이터를 불러오지 못했습니다", "프로젝트 설정과 인터넷 연결을 확인한 뒤 다시 연결하세요.", { retry: true });
  } finally {
    state.loading = false;
    $("reload").disabled = false;
  }
}

$("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const result = await state.client.auth.signInWithPassword({
      email: form.elements.email.value.trim(), password: form.elements.password.value
    });
    if (result.error) throw result.error;
    form.reset();
    await connect();
  } catch {
    $("gate-note").textContent = "로그인에 실패했습니다. 이메일과 비밀번호를 확인하세요.";
  } finally {
    button.disabled = false;
  }
});

$("sign-out").addEventListener("click", async () => {
  if (state.loading || state.saving) return;
  const { error } = await state.client.auth.signOut();
  if (error) { toast("로그아웃에 실패했습니다. 다시 시도하세요."); return; }
  state.user = null;
  state.parts = [];
  state.events = [];
  state.rows = [];
  state.partMap.clear();
  state.adjustments.clear();
  state.thumbnails.clear();
  $("table-rows").replaceChildren();
  state.role = null;
  await connect();
});

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

const text = (value) => escapeHtml(value || "—");
const numeric = (value) => value == null ? "—" : number.format(value);
const hasAdjustment = (event) => state.adjustments.get(event.id)?.plates != null;
const currentPlates = (event) => state.adjustments.get(event.id)?.plates ?? event.original_plates;

function filteredRows() {
  const input = $("search").value.trim().toLowerCase();
  const model = $("model").value;
  const status = $("status").value;
  const from = $("date-from").value;
  const to = $("date-to").value;
  const invalid = state.view === "events" && Boolean(from && to && from > to);
  $("filter-error").hidden = !invalid;
  $("filter-error").textContent = invalid ? "종료일은 시작일과 같거나 이후여야 합니다." : "";
  if (invalid) return [];
  const matchPart = (part, program) => {
    if (model && part.model !== model) return false;
    return !input || [part.part_no, part.name, part.model, part.assembly, program]
      .some((value) => value?.toLowerCase().includes(input));
  };
  if (state.view === "parts") return state.parts.filter((part) => matchPart(part));
  return state.events.filter((event) => {
    const part = state.partMap.get(event.part_id);
    if (!part || !matchPart(part, event.program)) return false;
    if (state.partFilter && part.id !== state.partFilter) return false;
    if (status === "undated" && (event.work_date || event.needs_review)) return false;
    if (status === "review" && !event.needs_review) return false;
    if (status in statusLabel && event.status !== status) return false;
    if ((from || to) && !event.work_date) return false;
    return !(from && event.work_date < from) && !(to && event.work_date > to);
  }).sort((a,b) => (b.work_date || "").localeCompare(a.work_date || "") ||
    state.partMap.get(a.part_id).source_row - state.partMap.get(b.part_id).source_row);
}

function render() {
  const isEvents = state.view === "events";
  const title = isEvents ? "절단 현황" : "품목 목록";
  $("breadcrumb").textContent = title;
  $("page-title").textContent = title;
  $("page-description").textContent = isEvents
    ? "날짜별 절단 수량을 조회하고 철판 매수를 조정하세요."
    : "BOM의 모델, 품번, 규격과 형상을 확인하세요.";
  $("table-title").textContent = state.partFilter && isEvents
    ? state.partMap.get(state.partFilter).part_no : (isEvents ? "절단 기록" : "BOM 품목");
  $("table-note").textContent = isEvents ? "완료일 / 네스팅 작성일 기준 · 수량은 BOM 원본" : "품목별 절단 기록은 조회 버튼으로 확인";
  $("metrics").hidden = !isEvents;
  $("search").placeholder = isEvents ? "품번, 품명, 프로그램명 검색" : "품번, 품명 검색";
  document.querySelectorAll("[data-event-filter]").forEach((node) => { node.hidden = !isEvents; });
  document.querySelectorAll("[data-view]").forEach((button) => {
    if (button.dataset.view === state.view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

  state.rows = filteredRows();
  const totals = { completed: 0, pending: 0 };
  if (isEvents) {
    for (const row of state.rows) totals[row.status] += Number(row.quantity ?? 0);
    $("metric-count").textContent = number.format(state.rows.length);
    $("metric-completed").textContent = number.format(totals.completed);
    $("metric-pending").textContent = number.format(totals.pending);
  }
  $("result-count").textContent = number.format(state.rows.length) + "건";
  const pages = Math.max(1, Math.ceil(state.rows.length / pageSize));
  state.page = Math.min(state.page, pages - 1);
  const start = state.page * pageSize;
  const visible = state.rows.slice(start, start + pageSize);
  $("previous").disabled = state.page === 0;
  $("next").disabled = state.page >= pages - 1;
  $("page-count").textContent = (state.page + 1) + " / " + pages;
  $("page-range").textContent = visible.length
    ? number.format(start + 1) + "–" + number.format(start + visible.length) + " / " + number.format(state.rows.length) + "건"
    : "0건";
  $("export").disabled = !visible.length;

  const columns = isEvents
    ? ["기준일", "상태", "형상", "품번 / 모델", "품명", "프로그램", "수량 (개)", "철판 (매)", "변경"]
    : ["형상", "모델", "품번", "품명", "분류", "재질", "두께 (mm)", "기록"];
  $("table-columns").innerHTML = "<tr>" + columns.map((name) =>
    '<th scope="col"' + (name.includes("(") ? ' class="number"' : "") + ">" + name + "</th>").join("") + "</tr>";
  $("table-rows").innerHTML = visible.length
    ? visible.map((row,index) => isEvents ? eventRow(row,index) : partRow(row,index)).join("")
    : '<tr><td class="empty" colspan="' + columns.length + '">조회 조건에 해당하는 데이터가 없습니다.</td></tr>';
  loadThumbnails(visible.map((row) => isEvents ? row.part_id : row.id));
}

function eventRow(event, index) {
  const part = state.partMap.get(event.part_id);
  const change = state.role === "editor" && !event.needs_review
    ? '<button class="button secondary" type="button" data-edit="' + index + '" aria-label="' +
      escapeHtml(part.part_no + " 철판 매수 조정") + '">조정</button>' : "—";
  return "<tr><td>" + text(event.work_date || (event.needs_review ? "확인 필요" : "미기재")) +
    "</td><td><span class=\"pill " + event.status + "\">" + statusLabel[event.status] + "</span>" +
    (event.needs_review ? "<small>원본 " + part.source_row + "행 확인</small>" : "") +
    '</td><td><span class="thumb" data-thumb="' + escapeHtml(part.id) + '">—</span></td>' +
    '<td><strong class="part-code">' + text(part.part_no) + "</strong><small>" + text(part.model) + "</small></td>" +
    '<td class="part-name">' + text(part.name || part.assembly) + "</td><td>" + text(event.program) +
    '</td><td class="number">' + numeric(event.quantity) + '</td><td class="number' +
    (hasAdjustment(event) ? ' changed" title="조정 전 매수 ' + numeric(event.original_plates) : "") +
    '">' + numeric(currentPlates(event)) + "</td><td>" + change + "</td></tr>";
}

function partRow(part, index) {
  return '<tr><td><span class="thumb" data-thumb="' + escapeHtml(part.id) + '">—</span></td>' +
    "<td>" + text(part.model) + '</td><td><strong class="part-code">' + text(part.part_no) +
    "</strong><small>" + text(part.assembly) + '</small></td><td class="part-name">' +
    text(part.name) + "</td><td>" + text(part.category) + "</td><td>" + text(part.material) +
    '</td><td class="number">' + numeric(part.thickness) +
    '</td><td><button class="button secondary" type="button" data-part="' + index + '">조회</button></td></tr>';
}

async function loadThumbnails(ids) {
  const missing = [...new Set(ids)].filter((id) => !state.thumbnails.has(id));
  if (state.mode === "remote" && missing.length) {
    const user = state.user;
    const response = await state.client.from("cutting_parts").select("id,thumbnail").in("id", missing);
    if (response.error || state.user !== user) return;
    for (const row of response.data) state.thumbnails.set(row.id, row.thumbnail);
  }
  $("table-rows").querySelectorAll("[data-thumb]").forEach((element) => {
    const image = state.thumbnails.get(element.dataset.thumb);
    if (!/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(image || "")) return;
    const thumbnail = document.createElement("img");
    thumbnail.className = "shape";
    thumbnail.src = image;
    thumbnail.alt = "품목 형상";
    element.replaceChildren(thumbnail);
  });
}

function resetPage() { state.page = 0; render(); }
function clearFilters() { state.partFilter = ""; filters.reset(); }
filters.addEventListener("submit", (event) => event.preventDefault());
filters.addEventListener("input", resetPage);
$("reset").addEventListener("click", () => { clearFilters(); resetPage(); });
$("previous").addEventListener("click", () => { state.page--; render(); });
$("next").addEventListener("click", () => { state.page++; render(); });
$("reload").addEventListener("click", connect);
$("retry").addEventListener("click", connect);
document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => {
  if ($("dashboard").hidden || state.view === button.dataset.view) return;
  clearFilters();
  state.view = button.dataset.view;
  resetPage();
}));

$("table-rows").addEventListener("click", (click) => {
  const button = click.target.closest("button");
  if (!button) return;
  if (button.dataset.part != null) {
    const part = state.rows[state.page * pageSize + Number(button.dataset.part)];
    clearFilters();
    state.partFilter = part.id;
    state.view = "events";
    resetPage();
  } else if (button.dataset.edit != null) {
    openEditor(state.rows[state.page * pageSize + Number(button.dataset.edit)]);
  }
});

function openEditor(event) {
  const part = state.partMap.get(event.part_id);
  state.editing = { event, revision: state.adjustments.get(event.id)?.revision ?? 0 };
  $("edit-item").textContent = [part.part_no, event.work_date || "날짜 미기재", event.program].filter(Boolean).join(" · ");
  $("edit-original").textContent = "BOM 원본 " + numeric(event.original_plates) + "매";
  $("edit-plates").value = currentPlates(event) ?? "";
  $("edit-error").hidden = true;
  $("restore").disabled = !hasAdjustment(event);
  dialog.showModal();
  $("edit-plates").focus();
}

async function savePlates(plates) {
  if (!state.editing || state.saving) return;
  const { event, revision } = state.editing;
  state.saving = true;
  $("save-plates").disabled = $("restore").disabled = $("close-edit").disabled = true;
  $("edit-error").hidden = true;
  try {
    let saved;
    if (state.mode === "preview") {
      const changes = new Map(previewAdjustments().map((row) => [row.event_id, row]));
      if ((changes.get(event.id)?.revision ?? 0) !== revision) throw { code: "PT409" };
      saved = { event_id: event.id, plates, revision: revision + 1 };
      changes.set(event.id, saved);
      localStorage.setItem(previewKey, JSON.stringify([...changes.values()]));
    } else {
      const result = await state.client.rpc("cutting_save_plates", {
        target_event: event.id, new_plates: plates, expected_revision: revision
      });
      if (result.error) throw result.error;
      saved = Array.isArray(result.data) ? result.data[0] : result.data;
    }
    state.adjustments.set(saved.event_id, saved);
    dialog.close();
    render();
    toast(state.mode === "preview" ? "이 브라우저의 미리보기에 저장했습니다." : "철판 매수를 저장했습니다.");
  } catch (error) {
    if (error.code === "PT409") {
      dialog.close();
      await connect();
      toast("다른 화면에서 매수가 변경되었습니다. 최신 매수를 확인하세요.");
    } else {
      $("edit-error").textContent = "저장하지 못했습니다. 연결과 편집 권한을 확인하세요.";
      $("edit-error").hidden = false;
    }
  } finally {
    state.saving = false;
    $("save-plates").disabled = $("close-edit").disabled = false;
    $("restore").disabled = !hasAdjustment(event);
  }
}

$("edit-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("edit-plates");
  if (input.reportValidity()) savePlates(input.valueAsNumber);
});
$("restore").addEventListener("click", () => savePlates(null));
$("close-edit").addEventListener("click", () => dialog.close());
dialog.addEventListener("cancel", (event) => { if (state.saving) event.preventDefault(); });

let toastTimer;
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5500);
}

function csvCell(value) {
  let string = String(value ?? "");
  if (/^\s*[=+@\-\t\r]/.test(string)) string = "'" + string;
  return '"' + string.replaceAll('"', '""') + '"';
}

$("export").addEventListener("click", () => {
  const isEvents = state.view === "events";
  const header = isEvents
    ? ["기준일","상태","모델","품번","품명","프로그램","원본 수량","원본 철판 매수","적용 철판 매수","원본 확인 필요","BOM 행"]
    : ["모델","품번","상위 품명","품명","분류","재질","두께(mm)","BOM 행"];
  const rows = state.rows.map((row) => {
    if (!isEvents) return [row.model,row.part_no,row.assembly,row.name,row.category,row.material,row.thickness,row.source_row];
    const part = state.partMap.get(row.part_id);
    return [row.work_date,statusLabel[row.status],part.model,part.part_no,part.name,row.program,row.quantity,
      row.original_plates,currentPlates(row),row.needs_review ? "예" : "",part.source_row];
  });
  const content = [header,...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\ufeff",content], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = isEvents ? "절단-현황.csv" : "BOM-품목.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

connect();

