import React, { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useEscClaim } from '../lib/escClaimRegistry.js'
import { backdropDismiss } from '../utils/backdropDismiss.js'
import './ConfirmDialog.css'

/**
 * 确认对话框组件
 * 用于替代 window.confirm
 * 
 * @param {boolean} isOpen - 是否显示对话框
 * @param {string} title - 对话框标题
 * @param {string} message - 对话框消息
 * @param {string} confirmText - 确认按钮文本
 * @param {string} cancelText - 取消按钮文本
 * @param {function} onConfirm - 确认回调
 * @param {function} onCancel - 取消回调
 */
export default function ConfirmDialog({
  isOpen,
  title = '确认',
  message,
  confirmText = '确定',
  cancelText = '取消',
  onConfirm,
  onCancel,
  children,
  busy = false,
  className = '',
  portalAttrs = null,
}) {
  useEscClaim(isOpen)
  useEffect(() => {
    const handleEscape = (event) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        isOpen &&
        !busy
      ) {
        event.preventDefault()
        onCancel?.()
      }
    }

    if (isOpen) {
      document.addEventListener('keydown', handleEscape)
      // 防止背景滚动
      document.body.style.overflow = 'hidden'
    }

    return () => {
      document.removeEventListener('keydown', handleEscape)
      document.body.style.overflow = ''
    }
  }, [isOpen, onCancel, busy])

  if (!isOpen) return null

  const handleConfirm = () => {
    if (!busy) onConfirm?.()
  }

  const handleCancel = () => {
    if (!busy) onCancel?.()
  }

  return createPortal(
    <div className={`confirm-dialog-overlay ${className}`} {...backdropDismiss(() => { if (!busy) onCancel?.() })}>
      <div
        className="confirm-dialog-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-busy={busy}
        {...(portalAttrs && typeof portalAttrs === 'object' ? portalAttrs : {})}
      >
        <div className="confirm-dialog-header">
          <h3 className="confirm-dialog-title">{title}</h3>
        </div>
        <div className="confirm-dialog-content">
          {message ? <p className="confirm-dialog-message">{message}</p> : null}
          {children}
        </div>
        <div className="confirm-dialog-footer">
          <button
            className="confirm-dialog-button confirm-dialog-button-cancel"
            disabled={busy}
            onClick={handleCancel}
          >
            {cancelText}
          </button>
          <button
            className="confirm-dialog-button confirm-dialog-button-confirm"
            disabled={busy}
            onClick={handleConfirm}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}