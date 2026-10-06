/**
 * DEV ONLY —— TaskAgendaPanel 截图用的隔离画面，不走真实登录/真实画布，但 tasks 是真实数据。
 * 访问 http://localhost:4000/#/dev-harness-agenda（见 index.js 里的 floatBallRoute 分支）。
 * 选型落地后连同该路由分支一起删除。
 *
 * 不编造示例任务：tasks 读 `window.__FLOPS_AGENDA_REAL_TASKS__`（截图脚本用只读 GET
 * /api/flowtask/tasks 拉到的真实项目任务，运行时注入，不落盘到任何源文件），不存在时就是
 * 空数组——如实呈现「这个项目今天真的没有任务」的空态，而不是用假数据垫着看着热闹。
 *
 * 安全约束（右键菜单/拖拽会真的改 tasks，这里绝不碰真实后端）：
 *   - tasks 落在本组件自己的 useState 里（种子是上面那份真实数据的快照），onTaskChange/setTasks
 *     只改这份本地 state，不发任何请求——和 TaskAgendaPanel 在生产环境里的真实行为一致（它自己
 *     也从不直接调后端，只调宿主传入的 onTaskChange/setTasks，真正的网络持久化是宿主
 *     ProjectGraphPanel 之外另一层 diff-sync 的事，这里只是没接那一层）。
 *   - 右键菜单里的 add_child/move_to_project 会调 getCoreDeps().taskApi，这个 harness 从未调用
 *     configureFlowTaskCore，taskApi 默认就是 null（core/deps.jsx 的安全缺省），所以这两个动作在
 *     这里天然是no-op，不可能打到真实网关——不是额外加的防护，是这套依赖注入架构本来的保证。
 *
 * 真实组件（CoplannerTaskDetailCard / TaskAgendaPanel）原样渲染。最上面那块「流程图画布」
 * 是静态装饰（浅色点阵 + 几个仿 FlowChart 节点形状/连线，复用同一套 --color-* / 节点圆角
 * token），只为撑出与生产环境相近的宽度/氛围，不接 ReactFlow 真实画布，避免为了截图去动
 * 用户正在用的真实项目/登录态。
 */
import { useState } from 'react';
import { TaskAgendaPanel } from '../flowtask-core';
import CoplannerTaskDetailCard from './CoplannerTaskDetailCard.jsx';
import './projects-tab.css';
import '../cowriter-desktop.css';

/** 真实的 4 个项目名（只是 id/name，不含任务内容），给「移动至项目」弹窗看着真实。 */
const REAL_PROJECTS = [
    { id: 'steven_personal', name: "Steven's", archived: false },
    { id: 'e-store', name: 'E-Store', archived: false },
    { id: 'kiri4dgs', name: 'Kiri 4DGS', archived: false },
    { id: 'flowtask', name: 'Flops 完善', archived: false },
];

const FAKE_NODES = [
    { x: 60, y: 54, w: 132, label: '需求评审文档', variant: 'done' },
    { x: 280, y: 24, w: 132, label: '接口联调' },
    { x: 280, y: 110, w: 132, label: 'UI 走查' },
    { x: 500, y: 66, w: 132, label: '修复登录崩溃', variant: 'doing' },
    { x: 500, y: 150, w: 132, label: '性能压测', variant: 'doing' },
    { x: 720, y: 104, w: 132, label: '上线前检查清单', variant: 'done' },
];
const FAKE_EDGES = [
    [0, 1],
    [0, 2],
    [1, 3],
    [2, 4],
    [3, 5],
    [4, 5],
];

function nodeCenter(n) {
    return { cx: n.x + n.w / 2, cy: n.y + 16 };
}

function FakeFlowCanvas() {
    return (
        <div
            className="projects-tab-graph-canvas"
            style={{
                flex: 1,
                minHeight: 0,
                position: 'relative',
                overflow: 'hidden',
                backgroundColor: 'var(--color-bg, #fafafa)',
                backgroundImage:
                    'radial-gradient(color-mix(in srgb, var(--color-text, #111) 10%, transparent) 1px, transparent 1px)',
                backgroundSize: '18px 18px',
            }}
        >
            <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}>
                {FAKE_EDGES.map(([a, b], i) => {
                    const p = nodeCenter(FAKE_NODES[a]);
                    const c = nodeCenter(FAKE_NODES[b]);
                    const mx = (p.cx + c.cx) / 2;
                    return (
                        <path
                            key={i}
                            d={`M ${p.cx + FAKE_NODES[a].w / 2 - 66},${p.cy} C ${mx},${p.cy} ${mx},${c.cy} ${c.cx - FAKE_NODES[b].w / 2 + 66},${c.cy}`}
                            fill="none"
                            stroke="var(--xy-edge-stroke-default, #b1b1b7)"
                            strokeWidth="1.5"
                        />
                    );
                })}
            </svg>
            {FAKE_NODES.map((n, i) => (
                <div
                    key={i}
                    style={{
                        position: 'absolute',
                        left: n.x,
                        top: n.y,
                        width: n.w,
                        height: 32,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '0 8px',
                        boxSizing: 'border-box',
                        borderRadius: 5,
                        border:
                            n.variant === 'doing'
                                ? '1.5px solid var(--color-info, #3672f4)'
                                : '1px solid var(--color-border-tertiary, #ccc)',
                        background: n.variant === 'done' ? 'var(--color-milestone-done-bg, #e6fde6)' : 'var(--color-surface, #fff)',
                        fontSize: 11,
                        color: 'var(--color-text, #333)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                    }}
                >
                    {n.label}
                </div>
            ))}
            <div
                style={{
                    position: 'absolute',
                    left: 16,
                    bottom: 12,
                    fontSize: 11,
                    color: 'var(--color-text-light, #ccc)',
                }}
            >
                流程图画布（静态装饰，不影响下方真实卡片组件）
            </div>
        </div>
    );
}

/** CoplannerPane.jsx:151-167 的 nodeContextMenuExtras 原样搬一份，验证侧栏菜单透传链路——
 *  真实 onClick 落 composer，这里只打日志，不接真实对话输入框（这个 harness 没有 composer）。 */
const STUB_NODE_CONTEXT_MENU_EXTRAS = [
    {
        key: 'insert_task_ref',
        label: '引用到对话',
        onClick: (taskId, taskData) => console.log('[harness] 引用到对话', taskId, taskData?.title),
    },
    {
        key: 'insert_task_ref_subtree',
        label: '引用任务及子树到对话',
        onClick: (taskId, taskData) => console.log('[harness] 引用任务及子树到对话', taskId, taskData?.title),
    },
];

/** 这个 harness 直接摆 TaskAgendaPanel，跳过了 ProjectGraphPanel.jsx 那层宿主接线——
 *  真实链路里「下一步」侧栏拿到的是 ProjectGraphPanel.jsx 用 agendaNodeContextMenuExtras
 *  按 key 剔掉 insert_task_ref_subtree 后的版本（画布 FlowChart 那边仍拿完整两项）。这里补一份
 *  同款过滤，让 harness 看到的菜单跟真实「下一步」侧栏一致，不必为了验证去碰真实项目画布。 */
const STUB_AGENDA_NODE_CONTEXT_MENU_EXTRAS = STUB_NODE_CONTEXT_MENU_EXTRAS.filter(
    (item) => item?.key !== 'insert_task_ref_subtree',
);

export default function AgendaOverviewHarness() {
    const [tasks, setTasks] = useState(() =>
        typeof window !== 'undefined' ? window.__FLOPS_AGENDA_REAL_TASKS__ || [] : [],
    );
    const handleTaskChange = (next) => {
        if (!next || next.id == null) return;
        setTasks((prev) => prev.map((t) => (String(t.id) === String(next.id) ? next : t)));
    };
    return (
        <div
            style={{
                width: '100vw',
                height: '100vh',
                background: '#e9eaec',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
            }}
        >
            <div
                className="ftc-root"
                style={{
                    width: 1200,
                    height: 860,
                    display: 'flex',
                    flexDirection: 'column',
                    background: 'var(--color-bg, #f5f5f6)',
                    borderRadius: 16,
                    overflow: 'hidden',
                    boxShadow: '0 1px 0 rgba(0,0,0,0.06)',
                }}
            >
                <FakeFlowCanvas />
                <div className="coplanner-detail-slot">
                    <CoplannerTaskDetailCard>
                        <TaskAgendaPanel
                            tasks={tasks}
                            onTaskSelect={() => {}}
                            onTaskChange={handleTaskChange}
                            setTasks={setTasks}
                            reloadProjectTasks={() => {}}
                            projects={REAL_PROJECTS}
                            nodeContextMenuExtras={STUB_AGENDA_NODE_CONTEXT_MENU_EXTRAS}
                            uiSize="small"
                        />
                    </CoplannerTaskDetailCard>
                </div>
            </div>
        </div>
    );
}
