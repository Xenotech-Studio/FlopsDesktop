/**
 * 在某 FlowTask 项目下创建子文件夹的弹窗（Desktop 版，直连远端 Flops 网关）。
 * 对齐 Web FlowtaskCreateFolderModal —— 调 POST /api/flowtask/projects/{projectId}/folders。
 *
 * @param {object} props
 * @param {boolean} props.open
 * @param {object|null} props.session                 含 server_base_url 等的会话
 * @param {string|null} props.projectId               目标项目 id
 * @param {string} [props.projectName]                用于标题展示
 * @param {() => void} props.onClose
 * @param {(folder: { id: string, name: string, project_id: string }) => void} props.onCreated
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useEscClaim } from '../lib/escClaimRegistry.js';
import { getMutationHeaders } from '../flowtaskCoreInit.js';
import { runFlowtaskGuardedWrite, setFlowtaskInteractionActive } from '../flowtask-core';
import { backdropDismiss } from '../utils/backdropDismiss.js';
import './project-folder-modal.css';

const serverBaseOf = (session) =>
    String(session?.server_base_url || '').trim().replace(/\/$/, '');

export default function ProjectFolderModal({
    open,
    session,
    projectId,
    projectName,
    onClose,
    onCreated,
}) {
    const [name, setName] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState(null);
    const inputRef = useRef(null);
    const modalInteractKeyRef = useRef(`folder-modal-${Math.random().toString(36).slice(2, 10)}`);

    useLayoutEffect(() => {
        const key = modalInteractKeyRef.current;
        const active = Boolean(open && projectId);
        setFlowtaskInteractionActive(projectId, key, active);
        return () => setFlowtaskInteractionActive(projectId, key, false);
    }, [open, projectId]);

    useEffect(() => {
        if (!open) return undefined;
        setName('');
        setError(null);
        setSubmitting(false);
        const t = setTimeout(() => {
            inputRef.current?.focus();
        }, 30);
        return () => clearTimeout(t);
    }, [open]);

    useEscClaim(open);
    useEffect(() => {
        if (!open) return undefined;
        const onKey = (e) => {
            if (e.key === 'Escape' && !submitting) onClose?.();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [open, onClose, submitting]);

    if (!open || !projectId) return null;

    const handleSubmit = async (e) => {
        e?.preventDefault?.();
        const trimmed = name.trim();
        if (!trimmed) {
            setError('文件夹名称不能为空');
            inputRef.current?.focus();
            return;
        }
        const base = serverBaseOf(session);
        if (!base) {
            setError('未连接到服务器');
            return;
        }
        try {
            setSubmitting(true);
            setError(null);
            let writeOk = false;
            let writeErr = '';
            const folder = await runFlowtaskGuardedWrite(
                projectId,
                {
                    op: 'create_folder',
                    targetKey: `folder:${projectId}:${trimmed}`,
                    isSuccess: () => ({ ok: writeOk, error: writeErr }),
                },
                async () => {
                    const res = await fetch(
                        `${base}/api/flowtask/projects/${encodeURIComponent(projectId)}/folders`,
                        {
                            method: 'POST',
                            headers: getMutationHeaders(),
                            body: JSON.stringify({ name: trimmed }),
                        },
                    );
                    if (!res.ok) {
                        let detail = '';
                        try {
                            const j = await res.json();
                            detail = j?.detail || j?.message || '';
                        } catch {
                            /* ignore */
                        }
                        writeErr = detail || `HTTP ${res.status}`;
                        throw new Error(writeErr);
                    }
                    const data = await res.json();
                    writeOk = true;
                    return data?.folder || data;
                },
            );
            onCreated?.(folder);
            onClose?.();
        } catch (err) {
            setError(err?.message || String(err));
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div
            className="project-folder-modal-backdrop"
            role="presentation"
            {...backdropDismiss(() => {
                if (!submitting) onClose?.();
            })}
        >
            <form
                className="project-folder-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="project-folder-modal-title"
                onClick={(e) => e.stopPropagation()}
                onSubmit={handleSubmit}
            >
                <div className="project-folder-modal-header">
                    <h2 id="project-folder-modal-title">新建文件夹</h2>
                    <button
                        type="button"
                        className="project-folder-modal-close"
                        onClick={() => !submitting && onClose?.()}
                        aria-label="关闭"
                        disabled={submitting}
                    >
                        ×
                    </button>
                </div>

                <div className="project-folder-modal-body">
                    <p className="project-folder-modal-hint">
                        将在项目「{projectName || projectId}」下创建一个文件夹用于归类对话。文件夹仅在 Flops 内可见。
                    </p>

                    <label className="project-folder-field">
                        <span className="project-folder-field-label">名称</span>
                        <input
                            ref={inputRef}
                            type="text"
                            className="project-folder-field-input"
                            placeholder="例如：竞品调研、需求评审…"
                            maxLength={80}
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            disabled={submitting}
                        />
                    </label>

                    {error ? <div className="project-folder-modal-error">{error}</div> : null}
                </div>

                <div className="project-folder-modal-footer">
                    <button
                        type="button"
                        className="project-folder-modal-btn project-folder-modal-btn--ghost"
                        onClick={() => !submitting && onClose?.()}
                        disabled={submitting}
                    >
                        取消
                    </button>
                    <button
                        type="submit"
                        className="project-folder-modal-btn project-folder-modal-btn--primary"
                        disabled={submitting || !name.trim()}
                    >
                        {submitting ? '创建中…' : '创建文件夹'}
                    </button>
                </div>
            </form>
        </div>
    );
}
