import { useEffect, useState, type FormEvent } from 'react';
import { LogOut, Trash2, UserPlus, Users, X } from 'lucide-react';
import type { WorkspaceInviteDoc, WorkspaceMemberDoc } from '../types';
import {
  addWorkspaceInvite,
  BOOTSTRAPPED_ADMIN_EMAIL,
  removeWorkspaceInvite,
  removeWorkspaceMember,
  subscribeWorkspaceInvites,
  subscribeWorkspaceMembers,
} from '../utils/customColumnsStore';
import { extractFirestoreErrorMessage } from '../lib/firebase';

interface CommentsAccessModalProps {
  workspaceId: string;
  currentUid: string;
  currentEmail: string;
  isAdmin: boolean;
  onSignOut: () => void;
  onClose: () => void;
}

export function CommentsAccessModal({
  workspaceId,
  currentUid,
  currentEmail,
  isAdmin,
  onSignOut,
  onClose,
}: CommentsAccessModalProps) {
  const [members, setMembers] = useState<WorkspaceMemberDoc[]>([]);
  const [invites, setInvites] = useState<WorkspaceInviteDoc[]>([]);
  const [emailInput, setEmailInput] = useState('');
  const [roleInput, setRoleInput] = useState<'editor' | 'admin'>('editor');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  useEffect(() => {
    if (!isAdmin) return;
    const unsubMembers = subscribeWorkspaceMembers(
      workspaceId,
      (list) => setMembers(list),
      (msg) => setError(extractFirestoreErrorMessage(new Error(msg))),
    );
    const unsubInvites = subscribeWorkspaceInvites(
      workspaceId,
      (list) => setInvites(list),
      (msg) => setError(extractFirestoreErrorMessage(new Error(msg))),
    );
    return () => {
      unsubMembers();
      unsubInvites();
    };
  }, [workspaceId, isAdmin]);

  const handleInvite = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmed = emailInput.trim().toLowerCase();
    if (!trimmed) {
      setError('Enter a Google account email address.');
      return;
    }
    setSubmitting(true);
    try {
      await addWorkspaceInvite({
        workspaceId,
        email: trimmed,
        role: roleInput,
        createdByUid: currentUid,
      });
      setEmailInput('');
    } catch (err) {
      setError(extractFirestoreErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/30 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Manage comments sync access"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[480px] bg-white border border-[#dadce0] rounded-xl shadow-[0_16px_40px_rgba(15,23,42,0.16)] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#e2e5e9] flex items-center justify-between bg-[#f8f9fa]">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-[#188038]" />
            <h2 className="text-sm font-semibold text-slate-900">Comments Database Access</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 p-1 rounded"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 text-xs">
          <div className="flex items-center justify-between gap-3 px-3 py-2.5 bg-[#f8f9fa] border border-[#e2e5e9] rounded-lg">
            <div className="min-w-0">
              <div className="text-[11px] text-slate-500">Signed in for Firestore sync</div>
              <div className="font-medium text-slate-900 truncate">{currentEmail}</div>
            </div>
            <button
              type="button"
              onClick={onSignOut}
              className="h-7 px-2.5 inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 bg-white border border-[#dadce0] rounded hover:bg-slate-50 shrink-0"
            >
              <LogOut className="w-3 h-3" />
              <span>Sign out</span>
            </button>
          </div>

          {isAdmin ? (
            <>
              <form onSubmit={handleInvite} className="space-y-2.5">
                <label
                  htmlFor="invite-email"
                  className="block font-medium text-slate-700"
                >
                  Authorize teammate email (Google sign-in)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="invite-email"
                    type="email"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="teammate@blinkswag.com"
                    className="flex-1 h-8 px-2.5 bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8]"
                  />
                  <select
                    value={roleInput}
                    onChange={(e) => setRoleInput(e.target.value === 'admin' ? 'admin' : 'editor')}
                    className="h-8 px-2 bg-white border border-[#d0d7de] rounded-md text-slate-700 focus:outline-none focus:border-[#1a73e8]"
                    aria-label="Member role"
                  >
                    <option value="editor">Editor</option>
                    <option value="admin">Admin</option>
                  </select>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="h-8 px-3 inline-flex items-center gap-1 font-medium text-white bg-[#188038] hover:bg-[#137333] disabled:opacity-60 rounded-md shrink-0"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>Add</span>
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  Authorized users share the same custom columns and saved comments across devices.
                </p>
              </form>

              {error && (
                <p role="alert" className="text-[#c5221f] bg-[#fce8e6] border border-[#f6aea9] rounded-md px-3 py-2">
                  {error}
                </p>
              )}

              <div className="space-y-3 max-h-56 overflow-y-auto sheet-scroll">
                <div>
                  <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
                    Authorized Invites ({invites.length})
                  </div>
                  {invites.length === 0 ? (
                    <p className="text-slate-400 italic py-1">No pending invites yet.</p>
                  ) : (
                    <div className="divide-y divide-[#e2e5e9] border border-[#e2e5e9] rounded-md">
                      {invites.map((inv) => (
                        <div key={inv.inviteId} className="px-3 py-2 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-slate-800 truncate">{inv.email}</div>
                            <div className="text-[10.5px] text-slate-500 capitalize">{inv.role}</div>
                          </div>
                          <button
                            type="button"
                            onClick={() => void removeWorkspaceInvite(workspaceId, inv.inviteId).catch((e) => setError(extractFirestoreErrorMessage(e)))}
                            className="p-1 text-slate-400 hover:text-[#c5221f] rounded"
                            title={`Remove invite for ${inv.email}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
                    Active Members ({members.length})
                  </div>
                  {members.length === 0 ? (
                    <p className="text-slate-400 italic py-1">No active members recorded yet.</p>
                  ) : (
                    <div className="divide-y divide-[#e2e5e9] border border-[#e2e5e9] rounded-md">
                      {members.map((m) => {
                        const isOwner = m.email.toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL;
                        return (
                          <div key={m.uid} className="px-3 py-2 flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-slate-800 truncate">{m.email}</div>
                              <div className="text-[10.5px] text-slate-500 capitalize">
                                {m.role}{isOwner ? ' · Workspace owner' : ''}
                              </div>
                            </div>
                            {!isOwner && m.uid !== currentUid && (
                              <button
                                type="button"
                                onClick={() => void removeWorkspaceMember(workspaceId, m.uid).catch((e) => setError(extractFirestoreErrorMessage(e)))}
                                className="p-1 text-slate-400 hover:text-[#c5221f] rounded"
                                title={`Remove ${m.email}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            <p className="text-slate-600 leading-relaxed">
              You have editor access to custom columns and saved comments. Contact{' '}
              <span className="font-medium text-slate-800">{BOOTSTRAPPED_ADMIN_EMAIL}</span> to
              add or remove teammates.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
