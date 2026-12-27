// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type {
  AdminProgressCandidatesResponse,
  AdminProgressSummary,
  AdminProgressWord,
  AdminUserProgressResponse,
} from "../../../api/types";
import { ToastProvider } from "../../../components/Toast";
import { AdminUserProgressPage } from "../AdminUserProgressPage";

const USER_ID = 7;
const progressPath = `/api/admin/users/${USER_ID}/progress`;
const candidatesPath = `/api/admin/users/${USER_ID}/progress/candidates`;
const addPath = `/api/admin/users/${USER_ID}/progress/words`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function apiError(status: number, message: string): Response {
  return json({ error: { code: "PROGRESS_WRITE_REJECTED", message } }, status);
}

function progressResponse(overrides: Partial<AdminUserProgressResponse> = {}): AdminUserProgressResponse {
  return {
    user: {
      id: USER_ID,
      username: "alice",
      role: "user",
      disabled: false,
      timezone: "Asia/Shanghai",
      createdAt: "2026-12-01T02:00:00.000Z",
      lastLoginAt: "2026-12-25T03:00:00.000Z",
    },
    summary: {
      totalTracked: 10,
      known: 1,
      toLearn: 2,
      learning: 3,
      learned: 4,
      banksWithProgress: 2,
      activeSessions: 0,
    },
    banks: [
      { id: 11, title: "四级核心", kind: "official", wordCount: 100, tracked: 6, known: 1, toLearn: 2, learning: 3, learned: 0 },
      { id: 12, title: "我的生词本", kind: "custom", wordCount: 20, tracked: 4, known: 0, toLearn: 0, learning: 0, learned: 4 },
    ],
    words: [
      {
        id: 101,
        wordId: 1001,
        bankId: 11,
        bankTitle: "四级核心",
        headword: "abandon",
        phoneticUs: "əˈbændən",
        phoneticUk: null,
        meaningZh: "放弃；抛弃",
        pos: "v.",
        status: "known",
        firstQueuedAt: null,
        firstHeardAt: "2026-12-20T08:00:00.000Z",
        learnedOn: null,
        learnedAt: null,
        createdAt: "2026-12-20T08:00:00.000Z",
        updatedAt: "2026-12-20T08:05:00.000Z",
      },
      {
        id: 102,
        wordId: 1002,
        bankId: 12,
        bankTitle: "我的生词本",
        headword: "beacon",
        phoneticUs: null,
        phoneticUk: null,
        meaningZh: "灯塔；指路明灯",
        pos: "n.",
        status: "learned",
        firstQueuedAt: null,
        firstHeardAt: null,
        learnedOn: "2026-12-24",
        learnedAt: "2026-12-24T09:00:00.000Z",
        createdAt: "2026-12-23T08:00:00.000Z",
        updatedAt: "2026-12-24T09:00:00.000Z",
      },
    ],
    total: 2,
    page: 1,
    limit: 20,
    totalPages: 1,
    filters: { bankId: null, status: "", q: "" },
    ...overrides,
  };
}

function candidatesResponse(overrides: Partial<AdminProgressCandidatesResponse> = {}): AdminProgressCandidatesResponse {
  return {
    bank: { id: 11, title: "四级核心", kind: "official", wordCount: 100 },
    words: [
      { id: 1003, headword: "candidate", phoneticUs: "ˈkændɪdət", phoneticUk: null, meaningZh: "候选人；候选的", pos: "n." },
      { id: 1004, headword: "crisp", phoneticUs: null, phoneticUk: "krɪsp", meaningZh: "脆的；清爽的", pos: "adj." },
    ],
    total: 2,
    page: 1,
    limit: 10,
    totalPages: 1,
    filters: { q: "" },
    ...overrides,
  };
}

type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;
interface StubHandlers {
  progress?: Handler;
  candidates?: Handler;
  add?: Handler;
  remove?: Handler;
}

function stubFetch(handlers: StubHandlers = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;
    if (method === "GET" && path === progressPath) {
      return handlers.progress ? handlers.progress(url, init) : json(progressResponse());
    }
    if (method === "GET" && path === candidatesPath) {
      return handlers.candidates ? handlers.candidates(url, init) : json(candidatesResponse());
    }
    if (method === "POST" && path === addPath) {
      return handlers.add ? handlers.add(url, init) : json({ ok: true, added: 2, skipped: 1, summary: progressResponse().summary });
    }
    if (method === "DELETE" && path.startsWith(`${addPath}/`)) {
      return handlers.remove ? handlers.remove(url, init) : json({ ok: true, removed: 1, summary: progressResponse().summary });
    }
    throw new Error(`unexpected fetch: ${method} ${url.pathname}${url.search}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

type FetchMock = ReturnType<typeof stubFetch>;

function findCalls(fetchMock: FetchMock, method: string, predicate: (url: URL) => boolean) {
  return fetchMock.mock.calls.filter((call) => {
    const init = call[1] as RequestInit | undefined;
    const actualMethod = (init?.method ?? "GET").toUpperCase();
    const url = new URL(String(call[0]), "http://localhost");
    return actualMethod === method && predicate(url);
  });
}

function progressCalls(fetchMock: FetchMock) {
  return findCalls(fetchMock, "GET", (url) => url.pathname === progressPath);
}

function candidatesCalls(fetchMock: FetchMock) {
  return findCalls(fetchMock, "GET", (url) => url.pathname === candidatesPath);
}

function lastProgressUrl(fetchMock: FetchMock): URL {
  const list = progressCalls(fetchMock);
  expect(list.length).toBeGreaterThan(0);
  const last = list[list.length - 1]!;
  return new URL(String(last[0]), "http://localhost");
}

function renderPage(path = `/admin/users/${USER_ID}/progress`) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ToastProvider>
        <Routes>
          <Route path="/admin/users/:userId/progress" element={<AdminUserProgressPage />} />
          <Route path="/admin/users" element={<div>账号管理列表</div>} />
        </Routes>
      </ToastProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
});

describe("AdminUserProgressPage", () => {
  it("展示用户信息、进度统计、记录与数据范围说明", async () => {
    stubFetch();
    renderPage();
    expect(screen.getByText("正在读取该用户的学习进度…")).toBeTruthy();
    expect(await screen.findByText("abandon")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "学习进度管理" })).toBeTruthy();
    expect(screen.getAllByText("alice").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Asia/Shanghai")).toBeTruthy();
    expect(screen.getByText("普通用户")).toBeTruthy();
    expect(screen.getByText("正常")).toBeTruthy();
    expect(screen.getByRole("link", { name: /返回账号管理/ }).getAttribute("href")).toBe("/admin/users");
    expect(document.body.textContent).toContain("user_words 学习进度");
    expect(document.body.textContent).toContain("不是词库词条本身");
    const stats = screen.getByRole("region", { name: "学习进度统计" });
    expect(Array.from(stats.querySelectorAll("strong")).map((el) => el.textContent)).toEqual(["10", "1", "2", "3", "4", "0"]);
    expect(Array.from(stats.querySelectorAll("div > span:last-child")).map((el) => el.textContent)).toEqual([
      "学习记录总数", "已认识", "待学", "在学", "已学会", "活跃会话",
    ]);
    expect(screen.getByText("放弃；抛弃")).toBeTruthy();
    expect(screen.getByText("灯塔；指路明灯")).toBeTruthy();
    expect(screen.getByText("2026-12-24")).toBeTruthy();
    expect(document.body.textContent).toContain("首次听音");
    expect(document.body.textContent).toContain("学会日期");
    expect(document.body.textContent).toContain("更新时间");
    expect(screen.queryByText(/进行中的学习会话/)).toBeNull();
    expect(screen.getByRole("button", { name: "移出进度：abandon" })).toBeTruthy();
  });

  it("词库、状态与关键字筛选会带参数查询，并可重置筛选", async () => {
    const fetchMock = stubFetch();
    renderPage();
    await screen.findByText("abandon");

    fireEvent.click(screen.getByRole("button", { name: /词库/ }));
    fireEvent.click(await screen.findByRole("option", { name: /四级核心/ }));
    await waitFor(() => expect(lastProgressUrl(fetchMock).searchParams.get("bankId")).toBe("11"));

    fireEvent.click(screen.getByRole("button", { name: /状态/ }));
    fireEvent.click(await screen.findByRole("option", { name: /已认识/ }));
    await waitFor(() => expect(lastProgressUrl(fetchMock).searchParams.get("status")).toBe("known"));

    const searchInput = screen.getByPlaceholderText("搜索单词或中文释义，提交后查询");
    fireEvent.change(searchInput, { target: { value: "  abandon  " } });
    fireEvent.click(screen.getByRole("button", { name: /^搜索$/ }));
    await waitFor(() => {
      const url = lastProgressUrl(fetchMock);
      expect(url.searchParams.get("q")).toBe("abandon");
      expect(url.searchParams.get("page")).toBe("1");
      expect(url.searchParams.get("bankId")).toBe("11");
      expect(url.searchParams.get("status")).toBe("known");
    });

    fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
    await waitFor(() => {
      const url = lastProgressUrl(fetchMock);
      expect(url.searchParams.has("bankId")).toBe(false);
      expect(url.searchParams.has("status")).toBe(false);
      expect(url.searchParams.has("q")).toBe(false);
    });
  });

  it("添加模态默认使用官方词库，多选后提交 known，toast 含 added/skipped 并重置状态", async () => {
    const fetchMock = stubFetch();
    renderPage();
    await screen.findByText("abandon");

    fireEvent.click(screen.getByRole("button", { name: /添加单词/ }));
    const dialog = await screen.findByRole("dialog", { name: "添加单词" });
    await within(dialog).findByText("candidate");
    expect(dialog.textContent).toContain("添加后这些词会以“已认识”状态写入该用户的 user_words 学习进度");
    expect(dialog.textContent).toContain("已在进度中的词会被后端跳过（skipped）");
    await waitFor(() => {
      const calls = candidatesCalls(fetchMock);
      expect(calls.length).toBe(1);
      const url = new URL(String(calls[0]![0]), "http://localhost");
      expect(url.searchParams.get("bankId")).toBe("11");
      expect(url.searchParams.get("page")).toBe("1");
      expect(url.searchParams.get("limit")).toBe("10");
    });

    const candidateBox = within(dialog).getByRole("checkbox", { name: /candidate/ }) as HTMLInputElement;
    const crispBox = within(dialog).getByRole("checkbox", { name: /crisp/ }) as HTMLInputElement;
    expect((within(dialog).getByRole("button", { name: /确认添加/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(candidateBox);
    fireEvent.click(crispBox);
    expect(candidateBox.checked).toBe(true);
    expect(crispBox.checked).toBe(true);
    const addButton = within(dialog).getByRole("button", { name: /确认添加/ }) as HTMLButtonElement;
    expect(addButton.textContent).toContain("2");
    expect(addButton.disabled).toBe(false);
    fireEvent.click(addButton);

    await waitFor(() => {
      const calls = findCalls(fetchMock, "POST", (url) => url.pathname === addPath);
      expect(calls.length).toBe(1);
      const init = calls[0]![1] as RequestInit;
      expect(JSON.parse(String(init.body))).toEqual({ bankId: 11, wordIds: [1003, 1004], status: "known" });
    });
    expect(await screen.findByText("已添加 2 个单词为“已认识”并计入进度，跳过 1 个已存在词")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加单词" })).toBeNull());
    await waitFor(() => expect(progressCalls(fetchMock).length).toBeGreaterThanOrEqual(2));

    fireEvent.click(screen.getByRole("button", { name: /添加单词/ }));
    const reopened = await screen.findByRole("dialog", { name: "添加单词" });
    await within(reopened).findByText("candidate");
    expect((within(reopened).getByRole("checkbox", { name: /candidate/ }) as HTMLInputElement).checked).toBe(false);
    expect(within(reopened).getByRole("button", { name: /确认添加/ }).textContent).toBe("确认添加");
  });

  it("添加模态默认采用当前词库筛选（自建词库）", async () => {
    const fetchMock = stubFetch();
    renderPage();
    await screen.findByText("abandon");
    fireEvent.click(screen.getByRole("button", { name: /词库/ }));
    fireEvent.click(await screen.findByRole("option", { name: /我的生词本/ }));
    await waitFor(() => expect(lastProgressUrl(fetchMock).searchParams.get("bankId")).toBe("12"));
    fireEvent.click(screen.getByRole("button", { name: /添加单词/ }));
    const dialog = await screen.findByRole("dialog", { name: "添加单词" });
    await waitFor(() => {
      const calls = candidatesCalls(fetchMock);
      expect(calls.length).toBe(1);
      const url = new URL(String(calls[0]![0]), "http://localhost");
      expect(url.searchParams.get("bankId")).toBe("12");
    });
    expect(dialog.textContent).toContain("我的生词本");
  });

  it("有活跃会话时显示后端拒绝警告，但不隐藏操作入口", async () => {
    stubFetch({
      progress: () => json(progressResponse({
        summary: { ...progressResponse().summary, activeSessions: 3 },
      })),
    });
    renderPage();
    await screen.findByText("abandon");
    const warning = screen.getByRole("alert");
    expect(warning.textContent).toContain("该用户有 3 个进行中的学习会话；同一词库内增删进度会被后端拒绝，请先让用户完成会话。");
    expect((screen.getByRole("button", { name: "移出进度：abandon" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: /添加单词/ })).toBeTruthy();
    expect(screen.getByText("活跃会话").parentElement?.classList.contains("is-warn")).toBe(true);
  });

  it("移出进度前展示不可撤销确认，成功后 toast 并刷新", async () => {
    const fetchMock = stubFetch();
    renderPage();
    await screen.findByText("abandon");
    fireEvent.click(screen.getByRole("button", { name: "移出进度：abandon" }));
    const dialog = await screen.findByRole("dialog", { name: "移出学习进度" });
    const text = dialog.textContent ?? "";
    expect(text).toContain("会移除该用户在该词的进度并清除其抗遗忘排期，词库词条和其他用户不受影响，完成后该词对该用户恢复为未学");
    expect(text).toContain("此操作不可撤销");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认移出" }));
    await waitFor(() => {
      const calls = findCalls(fetchMock, "DELETE", (url) => url.pathname === `${addPath}/1001`);
      expect(calls.length).toBe(1);
    });
    expect(await screen.findByText("已将「abandon」移出该用户进度，并清除其抗遗忘排期")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "移出学习进度" })).toBeNull());
    await waitFor(() => expect(progressCalls(fetchMock).length).toBeGreaterThanOrEqual(2));
  });

  it("移出遇 409 时显示后端中文消息、保留确认弹窗并刷新主数据", async () => {
    const backendMessage = "该词库存在进行中的学习会话，暂时不能修改学习进度";
    const fetchMock = stubFetch({ remove: () => apiError(409, backendMessage) });
    renderPage();
    await screen.findByText("abandon");
    fireEvent.click(screen.getByRole("button", { name: "移出进度：abandon" }));
    const dialog = await screen.findByRole("dialog", { name: "移出学习进度" });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认移出" }));
    await waitFor(() => expect(within(dialog).getByText(backendMessage)).toBeTruthy());
    expect(screen.getAllByText(backendMessage).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("dialog", { name: "移出学习进度" })).toBeTruthy();
    await waitFor(() => expect(progressCalls(fetchMock).length).toBeGreaterThanOrEqual(2));
  });

  it("首次加载失败时展示错误状态，可点击重试恢复", async () => {
    let attempts = 0;
    stubFetch({
      progress: () => {
        attempts += 1;
        return attempts === 1 ? Promise.reject(new Error("offline")) : json(progressResponse());
      },
    });
    renderPage();
    expect(await screen.findByText("学习进度加载失败")).toBeTruthy();
    expect(screen.getByText(/网络连接失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    expect(await screen.findByText("abandon")).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it("没有学习记录时显示空态和添加入口", async () => {
    const emptySummary: AdminProgressSummary = {
      totalTracked: 0, known: 0, toLearn: 0, learning: 0, learned: 0, banksWithProgress: 0, activeSessions: 0,
    };
    stubFetch({ progress: () => json(progressResponse({ summary: emptySummary, words: [], total: 0 })) });
    renderPage();
    expect(await screen.findByText("该用户还没有学习进度")).toBeTruthy();
    expect(document.body.textContent).toContain("添加不会改动词库词条或其他用户");
    expect(screen.getAllByRole("button", { name: /添加单词/ }).length).toBe(2);
  });

  it("非法用户编号显示提示与返回入口", async () => {
    stubFetch();
    renderPage("/admin/users/abc/progress");
    expect(screen.getByText("用户编号无效")).toBeTruthy();
    const backLinks = screen.getAllByRole("link", { name: /返回账号管理/ });
    expect(backLinks.length).toBe(2);
    expect(backLinks.every((link) => link.getAttribute("href") === "/admin/users")).toBe(true);
    expect(progressCalls(vi.mocked(fetch)).length).toBe(0);
  });
});
