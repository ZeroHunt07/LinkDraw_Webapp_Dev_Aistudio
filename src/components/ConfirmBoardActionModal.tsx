import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, Loader2, LogOut, Trash2, X } from 'lucide-react';
import type { WorkspaceBoard } from '../types/linkdraw';

interface ConfirmBoardActionModalProps {
  board: WorkspaceBoard;
  mode: 'delete' | 'leave';
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

export const ConfirmBoardActionModal: React.FC<ConfirmBoardActionModalProps> = ({
  board,
  mode,
  onConfirm,
  onClose,
}) => {
  const isDelete = mode === 'delete';
  const expectedPhrase = (board.title || '').trim() || 'DELETE';
  const [typedText, setTypedText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isVerified = !isDelete || typedText.trim() === expectedPhrase;
  const memberCount = board.memberUids?.length ?? 1;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, submitting]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isVerified || submitting) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : isDelete
          ? 'Unable to delete workspace. Please try again.'
          : 'Unable to leave workspace. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/55 flex items-center justify-center p-4"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-board-action-title"
        className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden text-slate-900 dark:text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
            <h2 id="confirm-board-action-title" className="text-base font-semibold">
              {isDelete ? 'Verify Workspace Deletion' : 'Leave Shared Workspace'}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close confirmation dialog"
            className="p-1 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div className="space-y-2 text-sm text-slate-600 dark:text-slate-300">
            {isDelete ? (
              <p>
                You are about to permanently delete{' '}
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {board.title || 'Untitled Workspace'}
                </span>
                . All pages, canvas diagrams, notes, and formulas in this workspace will be removed and cannot be undone.
              </p>
            ) : (
              <p>
                Leave{' '}
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {board.title || 'Untitled Workspace'}
                </span>
                ? You will lose access to this shared board unless invited again with a code.
              </p>
            )}

            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <span>{board.kind === 'shared' ? 'Shared Live' : 'Personal'}</span>
              {board.kind === 'shared' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {memberCount} {memberCount === 1 ? 'member' : 'members'}
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>Updated {new Date(board.updatedAt).toLocaleDateString()}</span>
            </div>
          </div>

          {isDelete && (
            <div className="space-y-2 pt-1">
              <label
                htmlFor="verify-delete-workspace-input"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                To prevent accidental deletion, type{' '}
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 select-all">
                  {expectedPhrase}
                </span>{' '}
                below:
              </label>
              <div className="relative">
                <input
                  id="verify-delete-workspace-input"
                  type="text"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                  value={typedText}
                  onChange={(e) => setTypedText(e.target.value)}
                  placeholder={expectedPhrase}
                  className="w-full px-3 py-2 pr-9 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-red-500/30 focus:border-red-500"
                />
                {typedText.length > 0 && isVerified && (
                  <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 absolute right-3 top-1/2 -translate-y-1/2" />
                )}
              </div>
            </div>
          )}

          {errorMsg && (
            <p className="text-xs text-red-600 dark:text-red-400">{errorMsg}</p>
          )}

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!isVerified || submitting}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {isDelete ? 'Deleting...' : 'Leaving...'}
                </>
              ) : isDelete ? (
                <>
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete Workspace
                </>
              ) : (
                <>
                  <LogOut className="w-3.5 h-3.5" />
                  Leave Workspace
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
