import React, { useCallback, useEffect, useState } from 'react';
import {
  Download,
  FileLock2,
  FileText,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  FamilyMember,
  Space,
  SpaceId,
  VaultDocument,
} from '@family-os/shared';
import { hubClient } from '../api/hubClient';

interface FileVaultPanelProps {
  member: FamilyMember;
  permittedSpaces: Space[];
  activeSpaceId: SpaceId;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export const FileVaultPanel: React.FC<FileVaultPanelProps> = ({
  member,
  permittedSpaces,
  activeSpaceId,
}) => {
  const [documents, setDocuments] = useState<VaultDocument[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeMode, setScopeMode] = useState<'active' | 'all_permitted'>('active');
  const [uploadSpaceId, setUploadSpaceId] = useState<SpaceId>(activeSpaceId);
  const [filename, setFilename] = useState('');
  const [contentText, setContentText] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUploadSpaceId(activeSpaceId);
  }, [activeSpaceId]);

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const docs = await hubClient.listVaultDocuments(member.id, {
        spaceId: scopeMode === 'active' ? activeSpaceId : undefined,
        query: searchQuery,
      });
      setDocuments(docs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load File Vault.');
    } finally {
      setLoading(false);
    }
  }, [member.id, activeSpaceId, scopeMode, searchQuery]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (member.role === 'kiosk') return;
    setUploading(true);
    setFeedback(null);
    setError(null);
    try {
      let targetFilename = filename.trim();
      let mimeType = 'text/plain';
      let contentBase64 = '';

      if (selectedFile) {
        targetFilename = targetFilename || selectedFile.name;
        mimeType = selectedFile.type || 'application/octet-stream';
        const buf = await selectedFile.arrayBuffer();
        contentBase64 = arrayBufferToBase64(buf);
      } else {
        targetFilename = targetFilename || 'vault-note.txt';
        const encoded = new TextEncoder().encode(contentText);
        contentBase64 = arrayBufferToBase64(encoded.buffer);
      }

      if (!contentBase64) {
        throw new Error('Provide file content or select a file to upload.');
      }

      const tags = tagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      const created = await hubClient.uploadVaultDocument(member.id, {
        filename: targetFilename,
        mimeType,
        spaceId: uploadSpaceId,
        contentBase64,
        tags,
      });

      setFilename('');
      setContentText('');
      setTagsText('');
      setSelectedFile(null);
      setFeedback(`Encrypted & indexed "${created.filename}" into ${created.spaceId}.`);
      await loadDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const handleDownload = async (doc: VaultDocument) => {
    setError(null);
    try {
      const { blob, filename: dlName } = await hubClient.downloadVaultDocument(
        member.id,
        doc.id,
        doc.filename
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = dlName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download denied.');
    }
  };

  const handleDelete = async (doc: VaultDocument) => {
    setFeedback(null);
    setError(null);
    try {
      await hubClient.deleteVaultDocument(member.id, doc.id);
      setFeedback(`Deleted "${doc.filename}" from ${doc.spaceId}.`);
      await loadDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete blocked by policy.');
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-300">
              <FileLock2 className="h-3.5 w-3.5" />
              <span>AES-256-GCM Encrypted · SQLite FTS5 Space-Scoped Search</span>
            </div>
            <h1 className="mt-2 text-lg font-semibold text-white">
              Encrypted Space-Scoped File Vault
            </h1>
            <p className="text-xs text-slate-400">
              Files are encrypted at rest with zero plaintext on disk and filtered strictly by{' '}
              <code className="font-mono text-slate-300">EffectiveSpaces</code>.
            </p>
          </div>

          <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900 p-1 text-xs">
            <button
              type="button"
              onClick={() => setScopeMode('active')}
              className={`rounded-lg px-2.5 py-1 font-medium ${
                scopeMode === 'active'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {activeSpaceId}
            </button>
            <button
              type="button"
              onClick={() => setScopeMode('all_permitted')}
              className={`rounded-lg px-2.5 py-1 font-medium ${
                scopeMode === 'all_permitted'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              All Permitted ({permittedSpaces.length})
            </button>
          </div>
        </div>

        {feedback && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
            {feedback}
          </div>
        )}
        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
            {error}
          </div>
        )}

        {/* FTS5 Search Input */}
        <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/70 px-3.5 py-2.5">
          <Search className="h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={`Search extracted text, filenames & tags via FTS5 (${scopeMode === 'active' ? activeSpaceId : 'permitted spaces'})…`}
            className="flex-1 bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-300">
            <ShieldCheck className="h-3 w-3" />
            ACL Enforced
          </span>
        </div>

        <div className="grid gap-5 lg:grid-cols-3">
          {/* Documents List */}
          <div className="space-y-3 lg:col-span-2">
            {loading ? (
              <div className="rounded-2xl border border-slate-800 p-8 text-center text-xs text-slate-400">
                Searching encrypted vault index…
              </div>
            ) : documents.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-800 p-8 text-center text-xs text-slate-400">
                No matching documents in your permitted Spaces.
              </div>
            ) : (
              documents.map((doc) => (
                <div
                  key={doc.id}
                  className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <FileText className="h-4 w-4 text-indigo-400" />
                        <h3 className="truncate text-sm font-semibold text-white">
                          {doc.filename}
                        </h3>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                          {doc.spaceId}
                        </span>
                        <span className="font-mono text-[10px] text-slate-500">
                          {doc.sizeBytes} B
                        </span>
                      </div>

                      <p className="mt-1.5 line-clamp-3 text-xs text-slate-300">
                        {doc.snippet ?? (doc.extractedText || '(Binary file — no extracted text)')}
                      </p>

                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {doc.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300"
                          >
                            #{tag}
                          </span>
                        ))}
                        {typeof doc.metadata.expiryDate === 'string' && (
                          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] text-amber-300">
                            expiry: {doc.metadata.expiryDate}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleDownload(doc)}
                        title="Decrypt & Download"
                        className="rounded-lg bg-slate-800 p-1.5 text-slate-200 hover:bg-indigo-600"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                      {member.role !== 'kiosk' && (
                        <button
                          type="button"
                          onClick={() => void handleDelete(doc)}
                          title="Delete document"
                          className="rounded-lg bg-slate-800 p-1.5 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Upload Form */}
          <form
            onSubmit={handleUpload}
            className="space-y-3 self-start rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Upload className="h-4 w-4 text-indigo-400" />
              <span>Encrypt & Upload Document</span>
            </div>

            <label className="block space-y-1 text-[11px] text-slate-400">
              <span>Target Space (permitted)</span>
              <select
                value={uploadSpaceId}
                onChange={(e) => setUploadSpaceId(e.target.value as SpaceId)}
                disabled={member.role === 'kiosk'}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {permittedSpaces.map((sp) => (
                  <option key={sp.id} value={sp.id}>
                    {sp.name} ({sp.id})
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1 text-[11px] text-slate-400">
              <span>Choose File (optional)</span>
              <input
                type="file"
                disabled={member.role === 'kiosk'}
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                className="w-full text-[11px] text-slate-300 file:mr-2 file:rounded-lg file:border-0 file:bg-slate-800 file:px-2.5 file:py-1 file:text-xs file:text-slate-200"
              />
            </label>

            <input
              type="text"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              placeholder="Filename (e.g. receipt-2026.txt)"
              disabled={member.role === 'kiosk'}
              className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />

            {!selectedFile && (
              <textarea
                rows={4}
                value={contentText}
                onChange={(e) => setContentText(e.target.value)}
                placeholder="Or paste text / invoice / warranty details to encrypt…"
                disabled={member.role === 'kiosk'}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            )}

            <input
              type="text"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder="Tags (comma-separated, e.g. tax, warranty)"
              disabled={member.role === 'kiosk'}
              className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />

            <button
              type="submit"
              disabled={
                uploading ||
                member.role === 'kiosk' ||
                (!selectedFile && !contentText.trim())
              }
              className="w-full rounded-lg bg-indigo-600 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {uploading ? 'Encrypting…' : 'Encrypt & Store in Vault'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
