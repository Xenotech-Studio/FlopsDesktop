import React, { useCallback, useEffect, useMemo, useState } from "react";
import "./ExecutorSharingSection.css";

/** 与服务端 executor_sharing.KEY_CUSTODY_NOTICE 一致（服务端随 API 也会返回同一段）。 */
const KEY_NOTICE =
  "共享执行端上运行的命令、文件和输出对机器主人可见；加密对话在这台机器上跑后台任务时，该对话的解密密钥会临时保存在这台机器上（仅该对话，不含账号主密钥），机器主人有能力获取它，也能修改自己设备上已派发任务的输出和完成状态。";

const SHARED_SUFFIX = " · shared";

function displayName(device) {
  const raw = String(device?.device_name || device?.raw_device_id || device?.device_id || "");
  return raw.endsWith(SHARED_SUFFIX) ? raw.slice(0, -SHARED_SUFFIX.length) : raw;
}

function errorText(e) {
  const msg = String(e?.message || e || "");
  if (/user not found/i.test(msg)) return "找不到该账号";
  if (/^not found$/i.test(msg)) return "当前 Core 版本不支持执行端共享，请升级 Core 后重试";
  if (/too many/i.test(msg)) return "操作过于频繁，请稍后再试";
  return msg || "操作失败";
}

/** 一台自己的执行端：查看 / 授权 / 撤回。 */
function OwnedDeviceShares({ coreApi, device }) {
  const deviceId = String(device?.device_id || "");
  const [open, setOpen] = useState(false);
  const [grantees, setGrantees] = useState(Array.isArray(device?.shared_with) ? device.shared_with : []);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (Array.isArray(device?.shared_with)) setGrantees(device.shared_with);
  }, [device?.shared_with]);

  const reload = useCallback(async () => {
    try {
      const res = await coreApi.localExecutorShares({ deviceId });
      if (Array.isArray(res?.grantees)) setGrantees(res.grantees);
    } catch (e) {
      setMessage(errorText(e));
    }
  }, [coreApi, deviceId]);

  const grant = useCallback(async () => {
    const uid = target.trim();
    if (!uid || busy) return;
    setBusy(true);
    setMessage("");
    try {
      await coreApi.localExecutorShareGrant({ deviceId, userId: uid });
      setTarget("");
      setMessage(`已授权给 ${uid}`);
      await reload();
    } catch (e) {
      setMessage(`授权失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  }, [busy, coreApi, deviceId, reload, target]);

  const revoke = useCallback(
    async (uid) => {
      if (busy) return;
      setBusy(true);
      setMessage("");
      try {
        await coreApi.localExecutorShareRevoke({ deviceId, userId: uid });
        setMessage(`已撤回 ${uid} 的授权（对方已启动的后台任务不会被强停）`);
        await reload();
      } catch (e) {
        setMessage(`撤回失败：${errorText(e)}`);
      } finally {
        setBusy(false);
      }
    },
    [busy, coreApi, deviceId, reload],
  );

  return (
    <li className="executor-share-device">
      <button
        type="button"
        className="executor-share-device-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`executor-share-dot${device?.online ? " is-online" : ""}`} aria-hidden />
        <span className="executor-share-device-name" title={deviceId}>
          {displayName(device)}
        </span>
        <span className="executor-share-device-meta">
          {device?.online ? "在线" : "离线"} · 已共享 {grantees.length}
        </span>
      </button>
      {open ? (
        <div className="executor-share-device-body">
          {grantees.length > 0 ? (
            <ul className="executor-share-grantees">
              {grantees.map((g) => (
                <li key={g.user_id} className="executor-share-grantee">
                  <code>{g.user_id}</code>
                  <button
                    type="button"
                    className="app-update-check-btn"
                    disabled={busy}
                    onClick={() => void revoke(g.user_id)}
                  >
                    撤回
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="executor-muted-line">尚未共享给任何账号</p>
          )}
          <div className="executor-share-form">
            <input
              type="text"
              className="executor-config-input"
              placeholder="对方账号 ID"
              value={target}
              disabled={busy}
              spellCheck={false}
              onChange={(e) => setTarget(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void grant();
                }
              }}
              aria-label="被授权账号 ID"
            />
            <button
              type="button"
              className="app-update-check-btn"
              disabled={busy || !target.trim()}
              onClick={() => void grant()}
            >
              授权
            </button>
          </div>
          {message ? (
            <p className="executor-hint-line" role="status">
              {message}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * 设置 → Executor →「设备共享」：
 * - 我的执行端（在线 / 有记录的离线）：授权给其他账号、撤回；
 * - 别人共享给我的执行端：带 shared 标识与主人账号，只能使用，不能转授。
 */
export default function ExecutorSharingSection({ coreApi, runtimeUp }) {
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const supported = typeof coreApi?.localExecutorShares === "function";

  const load = useCallback(async () => {
    if (!coreApi?.localExecutorDevices) return;
    setLoading(true);
    setError("");
    try {
      const res = await coreApi.localExecutorDevices();
      setDevices(Array.isArray(res?.devices) ? res.devices : []);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [coreApi]);

  useEffect(() => {
    if (runtimeUp) void load();
  }, [load, runtimeUp]);

  const owned = useMemo(() => devices.filter((d) => d && d.shared !== true), [devices]);
  const sharedWithMe = useMemo(() => devices.filter((d) => d && d.shared === true), [devices]);

  if (!runtimeUp) return null;

  return (
    <section className="executor-tab-section executor-share-section">
      <div className="executor-share-heading-row">
        <div className="executor-inline-heading">设备共享</div>
        <button type="button" className="app-update-check-btn" disabled={loading} onClick={() => void load()}>
          {loading ? "刷新中…" : "刷新"}
        </button>
      </div>
      <p className="executor-hint-line">
        把自己名下的执行端授权给其他账号后，对方可以像操作自己的设备一样操作它（浏览器能力暂不共享），不能再转授；你可以随时撤回，撤回不会强停对方已启动的后台任务。
        {KEY_NOTICE}
      </p>
      {error ? <p className="executor-hint-line executor-hint-line--warn">{error}</p> : null}
      {!supported ? (
        <p className="executor-hint-line executor-hint-line--warn">当前桌面端版本不支持授权管理，请升级应用。</p>
      ) : null}

      <div className="executor-share-subheading">我的执行端</div>
      {owned.length > 0 ? (
        <ul className="executor-share-list">
          {owned.map((d) =>
            supported ? (
              <OwnedDeviceShares key={d.device_id} coreApi={coreApi} device={d} />
            ) : (
              <li key={d.device_id} className="executor-share-device">
                <span className="executor-share-device-name">{displayName(d)}</span>
              </li>
            ),
          )}
        </ul>
      ) : (
        <p className="executor-muted-line">{loading ? "载入中…" : "暂无已登记的执行端"}</p>
      )}

      <div className="executor-share-subheading">别人共享给我的</div>
      {sharedWithMe.length > 0 ? (
        <ul className="executor-share-list">
          {sharedWithMe.map((d) => (
            <li key={d.device_id} className="executor-share-device">
              <div className="executor-share-device-head is-static">
                <span className={`executor-share-dot${d.online ? " is-online" : ""}`} aria-hidden />
                <span className="executor-share-device-name" title={d.device_id}>
                  {displayName(d)}
                </span>
                <span className="executor-capability-chip executor-share-badge">shared</span>
                <span className="executor-share-device-meta">
                  {d.online ? "在线" : "离线"} · 来自 {d.owner_user_id || "其他账号"}
                </span>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="executor-muted-line">暂无</p>
      )}
    </section>
  );
}
