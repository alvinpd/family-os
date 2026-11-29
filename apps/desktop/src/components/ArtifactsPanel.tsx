import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  ClipboardList,
  FileText,
  ListChecks,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  ShoppingCart,
  Trash2,
  Utensils,
  X,
} from 'lucide-react';
import type {
  Artifact,
  ArtifactKind,
  ChecklistItem,
  FamilyMember,
  MealPlanDay,
  Space,
  SpaceId,
} from '@family-os/shared';
import { hubClient } from '../api/hubClient';

interface ArtifactsPanelProps {
  member: FamilyMember;
  permittedSpaces: Space[];
  activeSpaceId: SpaceId;
  artifacts: Artifact[];
  selectedArtifactId: string | null;
  onSelectArtifact: (artifactId: string | null) => void;
  onArtifactsChanged: () => Promise<void>;
  onUndoAction?: (auditId: string) => Promise<void>;
  compact?: boolean;
}

const KIND_FILTERS: Array<{ id: 'all' | ArtifactKind; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'grocery_list', label: 'Grocery List' },
  { id: 'meal_plan', label: 'Meal Plan' },
  { id: 'checklist', label: 'Checklist' },
  { id: 'note', label: 'Note' },
];

function KindIcon({ kind, className = 'h-4 w-4' }: { kind: ArtifactKind; className?: string }) {
  if (kind === 'grocery_list') {
    return <ShoppingCart className={`${className} text-emerald-400`} />;
  }
  if (kind === 'meal_plan') {
    return <Utensils className={`${className} text-amber-400`} />;
  }
  if (kind === 'checklist') {
    return <ListChecks className={`${className} text-sky-400`} />;
  }
  return <FileText className={`${className} text-indigo-400`} />;
}

function SpaceBadge({ spaceId }: { spaceId: SpaceId }) {
  const isRestricted = spaceId === 'family:parents' || spaceId.endsWith(':private');
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${
        spaceId === 'family:parents'
          ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          : spaceId.endsWith(':private')
            ? 'border-purple-500/30 bg-purple-500/10 text-purple-300'
            : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
      }`}
    >
      {isRestricted && <Lock className="h-2.5 w-2.5" />}
      <span>{spaceId}</span>
    </span>
  );
}

export const ArtifactsPanel: React.FC<ArtifactsPanelProps> = ({
  member,
  permittedSpaces,
  activeSpaceId,
  artifacts,
  selectedArtifactId,
  onSelectArtifact,
  onArtifactsChanged,
  onUndoAction,
  compact = false,
}) => {
  const [kindFilter, setKindFilter] = useState<'all' | ArtifactKind>('all');
  const [spaceScope, setSpaceScope] = useState<'all' | 'active'>('all');

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newKind, setNewKind] = useState<ArtifactKind>('grocery_list');
  const [newSpaceId, setNewSpaceId] = useState<SpaceId>(activeSpaceId);
  const [newInitialBody, setNewInitialBody] = useState('');
  const [creating, setCreating] = useState(false);

  const [quickItemText, setQuickItemText] = useState('');
  const [quickItemQty, setQuickItemQty] = useState('');
  const [submittingItem, setSubmittingItem] = useState(false);

  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editingItemText, setEditingItemText] = useState('');
  const [editingItemQty, setEditingItemQty] = useState('');

  const [editingNote, setEditingNote] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftMarkdown, setDraftMarkdown] = useState('');

  const [editingMealPlan, setEditingMealPlan] = useState(false);
  const [draftDays, setDraftDays] = useState<MealPlanDay[]>([]);

  const [lastUndo, setLastUndo] = useState<{ auditId: string; label: string } | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isReadOnly = member.role === 'kiosk';

  useEffect(() => {
    if (permittedSpaces.some((s) => s.id === activeSpaceId)) {
      setNewSpaceId(activeSpaceId);
    } else if (permittedSpaces[0]) {
      setNewSpaceId(permittedSpaces[0].id);
    }
  }, [activeSpaceId, permittedSpaces]);

  const filteredArtifacts = useMemo(() => {
    return artifacts.filter((art) => {
      if (kindFilter !== 'all' && art.kind !== kindFilter) return false;
      if (spaceScope === 'active' && art.spaceId !== activeSpaceId) return false;
      return true;
    });
  }, [artifacts, kindFilter, spaceScope, activeSpaceId]);

  const selectedArtifact = useMemo(() => {
    if (filteredArtifacts.length === 0) return null;
    if (selectedArtifactId) {
      const exact = artifacts.find((a) => a.id === selectedArtifactId);
      if (exact) return exact;
    }
    return filteredArtifacts[0] ?? null;
  }, [artifacts, filteredArtifacts, selectedArtifactId]);

  useEffect(() => {
    if (!selectedArtifactId && filteredArtifacts[0]) {
      onSelectArtifact(filteredArtifacts[0].id);
    }
  }, [filteredArtifacts, selectedArtifactId, onSelectArtifact]);

  useEffect(() => {
    setEditingItemId(null);
    setEditingNote(false);
    setEditingMealPlan(false);
    if (selectedArtifact) {
      setDraftTitle(selectedArtifact.title);
      setDraftMarkdown(selectedArtifact.content.markdown ?? '');
      setDraftDays(selectedArtifact.content.days ? [...selectedArtifact.content.days] : []);
    }
  }, [selectedArtifact?.id, selectedArtifact?.version]);

  const handleCreateArtifact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnly || !newTitle.trim() || creating) return;
    setCreating(true);
    setError(null);
    setFeedback(null);
    try {
      let content: Artifact['content'] | undefined;
      let markdown: string | undefined;

      if (newKind === 'grocery_list' || newKind === 'checklist') {
        const now = new Date().toISOString();
        const lines = newInitialBody
          .split(/\r?\n|,/)
          .map((l) => l.trim())
          .filter(Boolean);
        content = {
          items: lines.map((text, idx) => ({
            id: `itm_init_${Date.now()}_${idx}`,
            text,
            checked: false,
            addedBy: member.displayName,
            addedAt: now,
          })),
        };
      } else if (newKind === 'meal_plan') {
        const lines = newInitialBody
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        content = {
          days: lines.map((line, idx) => {
            const colon = line.indexOf(':');
            if (colon > 0) {
              return {
                day: line.slice(0, colon).trim(),
                meal: line.slice(colon + 1).trim(),
              };
            }
            return { day: `Day ${idx + 1}`, meal: line };
          }),
        };
      } else {
        markdown = newInitialBody;
      }

      const res = await hubClient.createArtifact(member.id, {
        spaceId: newSpaceId,
        kind: newKind,
        title: newTitle.trim(),
        content,
        markdown,
      });

      setNewTitle('');
      setNewInitialBody('');
      setShowCreateForm(false);
      setLastUndo({ auditId: res.auditId, label: `Undo create "${res.artifact.title}"` });
      setFeedback(`Created "${res.artifact.title}" in ${res.artifact.spaceId}.`);
      onSelectArtifact(res.artifact.id);
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create artifact.');
    } finally {
      setCreating(false);
    }
  };

  const handleQuickAddItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedArtifact || isReadOnly || !quickItemText.trim() || submittingItem) return;
    setSubmittingItem(true);
    setError(null);
    setFeedback(null);
    try {
      const qty = quickItemQty.trim() || undefined;
      const parts = quickItemText
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      const items = parts.map((text) => (qty ? { text, quantity: qty } : text));
      const res = await hubClient.addArtifactItems(member.id, selectedArtifact.id, items);
      setQuickItemText('');
      setQuickItemQty('');

      if (res.auditId) {
        setLastUndo({
          auditId: res.auditId,
          label: `Undo adding ${res.addedItems.map((i) => i.text).join(', ')}`,
        });
      }
      if (res.dedupedItems.length > 0 && res.addedItems.length === 0) {
        setFeedback(`Already on list: ${res.dedupedItems.join(', ')}.`);
      } else if (res.dedupedItems.length > 0) {
        setFeedback(
          `Added ${res.addedItems.map((i) => i.text).join(', ')} (deduped: ${res.dedupedItems.join(', ')}).`
        );
      } else if (res.addedItems.length > 0) {
        setFeedback(`Added ${res.addedItems.map((i) => i.text).join(', ')}.`);
      }
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add item.');
    } finally {
      setSubmittingItem(false);
    }
  };

  const handleToggleItem = async (item: ChecklistItem) => {
    if (!selectedArtifact || isReadOnly) return;
    setError(null);
    try {
      const res = await hubClient.updateArtifactItem(member.id, selectedArtifact.id, item.id, {
        checked: !item.checked,
      });
      setLastUndo({
        auditId: res.auditId,
        label: `Undo ${res.item.checked ? 'check' : 'uncheck'} "${res.item.text}"`,
      });
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update item.');
    }
  };

  const handleSaveEditedItem = async (itemId: string) => {
    if (!selectedArtifact || isReadOnly || !editingItemText.trim()) return;
    setError(null);
    try {
      await hubClient.updateArtifactItem(member.id, selectedArtifact.id, itemId, {
        text: editingItemText.trim(),
        quantity: editingItemQty.trim() ? editingItemQty.trim() : null,
      });
      setEditingItemId(null);
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save item.');
    }
  };

  const handleDeleteItem = async (item: ChecklistItem) => {
    if (!selectedArtifact || isReadOnly) return;
    setError(null);
    try {
      const res = await hubClient.deleteArtifactItem(member.id, selectedArtifact.id, item.id);
      setLastUndo({ auditId: res.auditId, label: `Undo remove "${item.text}"` });
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove item.');
    }
  };

  const handleClearChecked = async () => {
    if (!selectedArtifact || isReadOnly) return;
    setError(null);
    try {
      const res = await hubClient.clearCheckedArtifactItems(member.id, selectedArtifact.id);
      if (res.auditId) {
        setLastUndo({
          auditId: res.auditId,
          label: `Undo clearing ${res.removedCount} item(s)`,
        });
      }
      setFeedback(`Cleared ${res.removedCount} checked item(s).`);
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear checked items.');
    }
  };

  const handleSaveNoteOrTitle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedArtifact || isReadOnly) return;
    setError(null);
    try {
      await hubClient.updateArtifact(member.id, selectedArtifact.id, {
        title: draftTitle.trim() || selectedArtifact.title,
        markdown: draftMarkdown,
      });
      setEditingNote(false);
      setFeedback(`Saved "${draftTitle.trim() || selectedArtifact.title}".`);
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save artifact.');
    }
  };

  const handleSaveMealPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedArtifact || isReadOnly) return;
    setError(null);
    try {
      const cleanDays = draftDays
        .map((d) => ({
          day: d.day.trim(),
          meal: d.meal.trim(),
          ...(d.notes?.trim() ? { notes: d.notes.trim() } : {}),
        }))
        .filter((d) => d.day && d.meal);
      await hubClient.updateArtifact(member.id, selectedArtifact.id, {
        title: draftTitle.trim() || selectedArtifact.title,
        content: { days: cleanDays },
      });
      setEditingMealPlan(false);
      setFeedback('Updated meal plan.');
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save meal plan.');
    }
  };

  const handleDeleteArtifact = async () => {
    if (!selectedArtifact || isReadOnly) return;
    setError(null);
    try {
      await hubClient.deleteArtifact(member.id, selectedArtifact.id);
      setFeedback(`Deleted "${selectedArtifact.title}".`);
      onSelectArtifact(null);
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete artifact.');
    }
  };

  const handleUndo = async () => {
    if (!lastUndo) return;
    setError(null);
    try {
      if (onUndoAction) {
        await onUndoAction(lastUndo.auditId);
      } else {
        await hubClient.undoAuditAction(member.id, lastUndo.auditId);
      }
      setLastUndo(null);
      setFeedback('Action undone.');
      await onArtifactsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not undo action.');
    }
  };

  const checklistItems = selectedArtifact?.content.items ?? [];
  const uncheckedCount = checklistItems.filter((i) => !i.checked).length;
  const checkedCount = checklistItems.length - uncheckedCount;
  const canDeleteSelected =
    Boolean(selectedArtifact) &&
    !isReadOnly &&
    (selectedArtifact?.spaceId !== 'family:parents' || member.role === 'parent');

  return (
    <div className={`flex flex-1 flex-col overflow-hidden ${compact ? 'p-3' : 'p-6'}`}>
      {/* Header & Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <ClipboardList className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-sm font-semibold text-white">Household Artifacts</h1>
            <p className="text-[11px] text-slate-400">
              Space-scoped Grocery Lists, Meal Plans, Checklists & Notes · Live sync
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setSpaceScope('all')}
              className={`rounded-md px-2 py-1 font-medium transition ${
                spaceScope === 'all' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              All Spaces
            </button>
            <button
              type="button"
              onClick={() => setSpaceScope('active')}
              className={`rounded-md px-2 py-1 font-medium transition ${
                spaceScope === 'active'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {activeSpaceId}
            </button>
          </div>

          {!isReadOnly && (
            <button
              type="button"
              onClick={() => setShowCreateForm((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              {showCreateForm ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              <span>{showCreateForm ? 'Cancel' : 'New Artifact'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Kind Filter Chips */}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {KIND_FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setKindFilter(f.id)}
            className={`rounded-full px-3 py-1 text-xs font-medium transition ${
              kindFilter === f.id
                ? 'bg-indigo-600 text-white'
                : 'border border-slate-800 bg-slate-900/70 text-slate-300 hover:bg-slate-800'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Feedback / Error / Undo */}
      {(error || feedback || lastUndo) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex-1">
            {error && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
                {error}
              </div>
            )}
            {!error && feedback && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-200">
                {feedback}
              </div>
            )}
          </div>
          {lastUndo && (
            <button
              type="button"
              onClick={() => void handleUndo()}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{lastUndo.label}</span>
            </button>
          )}
        </div>
      )}

      {/* New Artifact Form (restricted strictly to permittedSpaces) */}
      {showCreateForm && !isReadOnly && (
        <form
          onSubmit={handleCreateArtifact}
          className="mt-3 space-y-3 rounded-2xl border border-indigo-500/30 bg-slate-900/80 p-4"
        >
          <div className="text-xs font-semibold text-white">Create Household Artifact</div>
          <div className="grid gap-2.5 sm:grid-cols-3">
            <input
              type="text"
              required
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="Title (e.g. Weekend Camping Checklist)"
              className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none sm:col-span-1"
            />
            <select
              aria-label="Artifact kind"
              value={newKind}
              onChange={(e) => setNewKind(e.target.value as ArtifactKind)}
              className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            >
              <option value="grocery_list">Grocery List</option>
              <option value="meal_plan">Meal Plan</option>
              <option value="checklist">Checklist</option>
              <option value="note">Markdown Note</option>
            </select>
            <select
              aria-label="Artifact space"
              value={newSpaceId}
              onChange={(e) => setNewSpaceId(e.target.value as SpaceId)}
              className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            >
              {permittedSpaces.map((sp) => (
                <option key={sp.id} value={sp.id}>
                  {sp.name} ({sp.id})
                </option>
              ))}
            </select>
          </div>
          <textarea
            rows={2}
            value={newInitialBody}
            onChange={(e) => setNewInitialBody(e.target.value)}
            placeholder={
              newKind === 'note'
                ? 'Markdown note content…'
                : newKind === 'meal_plan'
                  ? 'Optional days (e.g. Monday: Tacos)'
                  : 'Optional initial items (comma or newline separated)…'
            }
            className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
          />
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={creating || !newTitle.trim()}
              className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {creating ? 'Creating…' : 'Create Artifact'}
            </button>
          </div>
        </form>
      )}

      {/* Main Master-Detail Content */}
      <div
        className={`mt-4 flex min-h-0 flex-1 gap-4 overflow-hidden ${
          compact ? 'flex-col' : 'flex-col lg:flex-row'
        }`}
      >
        {/* Artifact List */}
        <div
          className={`space-y-2 overflow-y-auto ${
            compact ? 'max-h-44 shrink-0' : 'w-full shrink-0 lg:w-76'
          }`}
        >
          {filteredArtifacts.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 p-5 text-center text-xs text-slate-400">
              No artifacts match this filter.
            </div>
          ) : (
            filteredArtifacts.map((art) => {
              const isSelected = selectedArtifact?.id === art.id;
              const items = art.content.items ?? [];
              const remaining = items.filter((i) => !i.checked).length;
              return (
                <button
                  key={art.id}
                  type="button"
                  onClick={() => onSelectArtifact(art.id)}
                  className={`flex w-full flex-col gap-1.5 rounded-xl border p-3 text-left transition ${
                    isSelected
                      ? 'border-indigo-500/60 bg-indigo-600/15 text-white'
                      : 'border-slate-800 bg-slate-900/60 text-slate-300 hover:bg-slate-900'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 text-xs font-semibold">
                      <KindIcon kind={art.kind} className="h-4 w-4 shrink-0" />
                      <span className="truncate">{art.title}</span>
                    </span>
                    {(art.kind === 'grocery_list' || art.kind === 'checklist') && (
                      <span className="shrink-0 rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                        {remaining} open
                      </span>
                    )}
                    {art.kind === 'meal_plan' && (
                      <span className="shrink-0 rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-amber-300">
                        {(art.content.days ?? []).length} days
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <SpaceBadge spaceId={art.spaceId} />
                    <span className="font-mono text-[10px] text-slate-500">
                      {art.ownerBotId} · v{art.version}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Selected Artifact Detail */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900/50 p-4">
          {!selectedArtifact ? (
            <div className="flex flex-1 items-center justify-center text-xs text-slate-400">
              Select an artifact to view or edit.
            </div>
          ) : (
            <div className="space-y-4">
              {/* Detail Header */}
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <KindIcon kind={selectedArtifact.kind} className="h-5 w-5" />
                    <h2 className="text-base font-semibold text-white">
                      {selectedArtifact.title}
                    </h2>
                    <SpaceBadge spaceId={selectedArtifact.spaceId} />
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Owner: <span className="font-mono text-slate-300">{selectedArtifact.ownerBotId}</span> ·
                    Version {selectedArtifact.version} · Updated by{' '}
                    <span className="text-slate-200">{selectedArtifact.updatedByMemberId}</span>
                    {selectedArtifact.updatedByBotId
                      ? ` via ${selectedArtifact.updatedByBotId}`
                      : ''}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {selectedArtifact.kind === 'note' && !isReadOnly && (
                    <button
                      type="button"
                      onClick={() => setEditingNote((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>{editingNote ? 'Cancel' : 'Edit Note'}</span>
                    </button>
                  )}
                  {selectedArtifact.kind === 'meal_plan' && !isReadOnly && (
                    <button
                      type="button"
                      onClick={() => setEditingMealPlan((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>{editingMealPlan ? 'Cancel' : 'Edit Plan'}</span>
                    </button>
                  )}
                  {canDeleteSelected && (
                    <button
                      type="button"
                      onClick={() => void handleDeleteArtifact()}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-200 hover:bg-rose-500/20"
                      title="Delete Artifact"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>Delete</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Grocery List & Checklist View */}
              {(selectedArtifact.kind === 'grocery_list' ||
                selectedArtifact.kind === 'checklist') && (
                <div className="space-y-3">
                  {!isReadOnly && (
                    <form onSubmit={handleQuickAddItem} className="flex flex-wrap gap-2">
                      <input
                        type="text"
                        value={quickItemText}
                        onChange={(e) => setQuickItemText(e.target.value)}
                        placeholder={
                          selectedArtifact.kind === 'grocery_list'
                            ? 'Quick add groceries (e.g. Milk, Coffee)…'
                            : 'Add checklist item…'
                        }
                        className="min-w-[180px] flex-1 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                      />
                      <input
                        type="text"
                        value={quickItemQty}
                        onChange={(e) => setQuickItemQty(e.target.value)}
                        placeholder="Qty (opt)"
                        className="w-24 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={!quickItemText.trim() || submittingItem}
                        className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>Add</span>
                      </button>
                    </form>
                  )}

                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span>
                      <strong className="text-slate-200">{uncheckedCount}</strong> active ·{' '}
                      <strong className="text-slate-200">{checkedCount}</strong> checked
                    </span>
                    {checkedCount > 0 && !isReadOnly && (
                      <button
                        type="button"
                        onClick={() => void handleClearChecked()}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                      >
                        Clear checked ({checkedCount})
                      </button>
                    )}
                  </div>

                  {checklistItems.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
                      This list is empty. Add an item above or tell Home Chef / Family Scheduler!
                    </div>
                  ) : (
                    <ul className="space-y-2">
                      {checklistItems.map((item) => {
                        const isEditing = editingItemId === item.id;
                        return (
                          <li
                            key={item.id}
                            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 transition ${
                              item.checked
                                ? 'border-emerald-500/20 bg-emerald-500/5 text-slate-400'
                                : 'border-slate-800 bg-slate-950/70 text-slate-100'
                            }`}
                          >
                            {isEditing ? (
                              <div className="flex flex-1 flex-wrap items-center gap-2">
                                <input
                                  type="text"
                                  value={editingItemText}
                                  onChange={(e) => setEditingItemText(e.target.value)}
                                  className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-white focus:border-indigo-500 focus:outline-none"
                                />
                                <input
                                  type="text"
                                  value={editingItemQty}
                                  onChange={(e) => setEditingItemQty(e.target.value)}
                                  placeholder="Qty"
                                  className="w-20 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white focus:border-indigo-500 focus:outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleSaveEditedItem(item.id)}
                                  className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white"
                                >
                                  Save
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingItemId(null)}
                                  className="rounded-lg bg-slate-800 px-2 py-1 text-[11px] text-slate-300"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <>
                                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                  <button
                                    type="button"
                                    disabled={isReadOnly}
                                    onClick={() => void handleToggleItem(item)}
                                    aria-label={`Toggle ${item.text}`}
                                    className="shrink-0 text-slate-400 hover:text-emerald-400 disabled:opacity-50"
                                  >
                                    {item.checked ? (
                                      <CheckCircle2 className="h-4.5 w-4.5 text-emerald-400" />
                                    ) : (
                                      <Circle className="h-4.5 w-4.5" />
                                    )}
                                  </button>
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span
                                        className={`text-xs font-medium ${
                                          item.checked ? 'line-through opacity-70' : 'text-white'
                                        }`}
                                      >
                                        {item.text}
                                      </span>
                                      {item.quantity && (
                                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-indigo-300">
                                          {item.quantity}
                                        </span>
                                      )}
                                      {item.category && (
                                        <span className="rounded bg-slate-800/80 px-1.5 py-0.5 text-[10px] text-slate-400">
                                          {item.category}
                                        </span>
                                      )}
                                    </div>
                                    <div className="mt-0.5 text-[10px] text-slate-500">
                                      Added by {item.addedBy}
                                    </div>
                                  </div>
                                </div>

                                {!isReadOnly && (
                                  <div className="flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingItemId(item.id);
                                        setEditingItemText(item.text);
                                        setEditingItemQty(item.quantity ?? '');
                                      }}
                                      aria-label={`Edit ${item.text}`}
                                      className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleDeleteItem(item)}
                                      aria-label={`Remove ${item.text}`}
                                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                )}
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}

              {/* Meal Plan View / Edit */}
              {selectedArtifact.kind === 'meal_plan' && (
                <div className="space-y-3">
                  {editingMealPlan ? (
                    <form onSubmit={handleSaveMealPlan} className="space-y-3">
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                      />
                      <div className="space-y-2">
                        {draftDays.map((d, idx) => (
                          <div
                            key={`${d.day}_${idx}`}
                            className="grid gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 sm:grid-cols-12"
                          >
                            <input
                              type="text"
                              value={d.day}
                              onChange={(e) =>
                                setDraftDays((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, day: e.target.value } : row
                                  )
                                )
                              }
                              placeholder="Day"
                              className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs text-white sm:col-span-3"
                            />
                            <input
                              type="text"
                              value={d.meal}
                              onChange={(e) =>
                                setDraftDays((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, meal: e.target.value } : row
                                  )
                                )
                              }
                              placeholder="Meal"
                              className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs text-white sm:col-span-4"
                            />
                            <input
                              type="text"
                              value={d.notes ?? ''}
                              onChange={(e) =>
                                setDraftDays((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, notes: e.target.value } : row
                                  )
                                )
                              }
                              placeholder="Notes"
                              className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-300 sm:col-span-4"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                setDraftDays((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="inline-flex items-center justify-center rounded-lg bg-rose-500/15 p-1.5 text-rose-300 sm:col-span-1"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                      <div className="flex items-center justify-between">
                        <button
                          type="button"
                          onClick={() =>
                            setDraftDays((prev) => [
                              ...prev,
                              { day: 'Weekend', meal: '', notes: '' },
                            ])
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>Add Day</span>
                        </button>
                        <button
                          type="submit"
                          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                        >
                          <Save className="h-3.5 w-3.5" />
                          <span>Save Plan</span>
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {(selectedArtifact.content.days ?? []).map((entry, idx) => (
                        <div
                          key={`${entry.day}_${idx}`}
                          className="rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                        >
                          <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                            {entry.day}
                          </div>
                          <div className="mt-1 text-xs font-semibold text-white">
                            {entry.meal}
                          </div>
                          {entry.notes && (
                            <p className="mt-1 text-[11px] text-slate-400">{entry.notes}</p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Markdown Note View / Edit */}
              {selectedArtifact.kind === 'note' && (
                <div className="space-y-3">
                  {editingNote ? (
                    <form onSubmit={handleSaveNoteOrTitle} className="space-y-3">
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                      />
                      <textarea
                        rows={8}
                        value={draftMarkdown}
                        onChange={(e) => setDraftMarkdown(e.target.value)}
                        placeholder="Write markdown notes…"
                        className="w-full rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                      />
                      <div className="flex justify-end">
                        <button
                          type="submit"
                          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                        >
                          <Save className="h-3.5 w-3.5" />
                          <span>Save Note</span>
                        </button>
                      </div>
                    </form>
                  ) : (
                    <pre className="whitespace-pre-wrap rounded-xl border border-slate-800 bg-slate-950/70 p-4 font-sans text-xs leading-relaxed text-slate-200">
                      {selectedArtifact.content.markdown || '(Empty note — click Edit Note to write.)'}
                    </pre>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
