---
title: "UI Component Specifications"
created: 2025-01-29
updated: 2026-12-29
tags: [ui, components, react]
status: historical
---

# UI Component Specifications

> **Historical.** An early design, kept for its reasoning. Parts of it were built differently or not at all, and
> some files, endpoints and screens it names do not exist. What Omni does today: the API serves no dashboard. Omni's screens are in the Automagik desktop app, see the README.

> Detailed specifications for UI components that don't exist in v1 or need significant changes for v2.

> Related: [[overview|Architecture Overview]], [[ui-reuse|UI Reuse Strategy]]

## Component Library

Omni v2 UI uses [shadcn/ui](https://ui.shadcn.com/) components with Tailwind CSS. All custom components should follow shadcn patterns.

---

## Batch Jobs UI

### BatchJobsList Component

Displays all batch jobs with filtering and status.

```tsx
interface BatchJobsListProps {
  defaultStatus?: ('pending' | 'running' | 'completed' | 'failed' | 'cancelled')[];
  defaultType?: string[];
  pageSize?: number;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Batch Jobs                                           [+ New Job] [Refresh]  │
├─────────────────────────────────────────────────────────────────────────────┤
│ Filters: [Status ▼] [Type ▼] [Instance ▼]                      [Search...] │
├─────────────────────────────────────────────────────────────────────────────┤
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ ● Running   media_reprocess    wa-main                   45/120 (37%)  │ │
│ │             Started 5 min ago                        [View] [Cancel]   │ │
│ ├─────────────────────────────────────────────────────────────────────────┤ │
│ │ ✓ Completed media_reprocess    wa-support               500/500 (100%)│ │
│ │             Completed 1 hour ago  Cost: $2.34             [View]       │ │
│ ├─────────────────────────────────────────────────────────────────────────┤ │
│ │ ✗ Failed    media_reprocess    discord-bot              23/100 (23%)  │ │
│ │             Failed 2 hours ago  Error: Rate limited       [View] [Retry]│ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│                                                                              │
│                              [< Prev] Page 1 of 3 [Next >]                  │
└─────────────────────────────────────────────────────────────────────────────┘
```

**API Integration:**
```typescript
// Query
const { data, isLoading } = useQuery({
  queryKey: ['batch-jobs', filters],
  queryFn: () => api.batchJobs.list(filters),
  refetchInterval: 5000,  // Poll while jobs are running
});

// Mutations
const cancelMutation = useMutation({
  mutationFn: (jobId: string) => api.batchJobs.cancel(jobId),
});
```

### BatchJobProgress Component

Real-time progress display for a single batch job.

```tsx
interface BatchJobProgressProps {
  jobId: string;
  showDetails?: boolean;
  onComplete?: (job: BatchJob) => void;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Media Reprocessing - wa-main                                    ● Running  │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ Progress: [████████████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░] 45/120 (37%)     │
│                                                                              │
│ ┌──────────────────┬──────────────────┬──────────────────┐                  │
│ │ Processed: 42    │ Failed: 3        │ Skipped: 0       │                  │
│ └──────────────────┴──────────────────┴──────────────────┘                  │
│                                                                              │
│ Current: processing message abc123...                                        │
│ Elapsed: 5:32                                                                │
│ Est. Remaining: ~8:15                                                        │
│                                                                              │
│ [Show Failed Items]                                              [Cancel]   │
└─────────────────────────────────────────────────────────────────────────────┘
```

### BatchJobDetails Component

Detailed view with item-level results.

```tsx
interface BatchJobDetailsProps {
  jobId: string;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Job Details: job-abc123                                      [Back to List] │
├─────────────────────────────────────────────────────────────────────────────┤
│ Type: media_reprocess          │ Instance: wa-main                          │
│ Status: Completed              │ Duration: 12:34                            │
│ Total Items: 500               │ Cost: $2.34                                │
├─────────────────────────────────────────────────────────────────────────────┤
│ Summary                                                                      │
│ ┌─────────────────┬─────────────────┬─────────────────┬─────────────────┐  │
│ │ ✓ Processed     │ ✗ Failed        │ ⊘ Skipped       │ Total           │  │
│ │     485         │     12          │     3           │    500          │  │
│ └─────────────────┴─────────────────┴─────────────────┴─────────────────┘  │
├─────────────────────────────────────────────────────────────────────────────┤
│ Items                                                 Filter: [All ▼]       │
│ ┌──────────────────────────────────────────────────────────────────────┐   │
│ │ msg-001  │ audio    │ ✓ Processed │ "Hello, how are you..."         │   │
│ │ msg-002  │ image    │ ✓ Processed │ "A photo of a sunset..."        │   │
│ │ msg-003  │ audio    │ ✗ Failed    │ Error: File not found           │   │
│ │ msg-004  │ document │ ⊘ Skipped   │ Already processed               │   │
│ └──────────────────────────────────────────────────────────────────────┘   │
│                              [< Prev] Page 1 of 10 [Next >]                 │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Provider Configuration Form

### ProviderForm Component

Multi-schema provider configuration with dynamic fields.

```tsx
interface ProviderFormProps {
  provider?: Provider;          // For editing
  onSubmit: (data: ProviderData) => Promise<void>;
  onCancel: () => void;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Create Provider                                                   [X Close] │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ Name *                                                                       │
│ [My OpenAI Provider                                                    ]    │
│                                                                              │
│ Schema Type *                                                                │
│ [OpenAI Compatible ▼]                                                        │
│   ○ OpenAI Compatible - OpenAI, Azure, Groq, Together AI, Ollama...         │
│   ○ Anthropic - Claude models                                                │
│   ○ Agno - Automagik Agents platform                                         │
│   ○ Custom - Define your own API schema                                      │
│                                                                              │
│ ───────────────────────────────────────────────────────────────────────────│
│                                                                              │
│ Base URL *                                                                   │
│ [https://api.openai.com/v1                                             ]    │
│                                                                              │
│ API Key *                                                                    │
│ [sk-...                                                           ] [Show]  │
│                                                                              │
│ ─────────────────────── Schema Configuration ───────────────────────────── │
│                                                                              │
│ Model *                              │ System Prompt                         │
│ [gpt-4o                         ▼]  │ [You are a helpful assistant...  ]   │
│                                      │                                       │
│ Max Tokens                           │ Temperature                           │
│ [4096                           ]    │ [0.7                            ]    │
│                                                                              │
│ [x] Enable Streaming                                                         │
│                                                                              │
│ ───────────────────────────────────────────────────────────────────────────│
│                                                                              │
│                                              [Test Connection] [Cancel] [Save]│
└─────────────────────────────────────────────────────────────────────────────┘
```

**Schema-Specific Fields:**

```typescript
const SCHEMA_FIELDS: Record<ProviderSchema, FieldConfig[]> = {
  openai: [
    { name: 'model', type: 'select', required: true, options: ['gpt-4o', 'gpt-4-turbo', 'gpt-3.5-turbo'] },
    { name: 'systemPrompt', type: 'textarea', required: false },
    { name: 'maxTokens', type: 'number', required: false, default: 4096 },
    { name: 'temperature', type: 'slider', required: false, min: 0, max: 2, default: 0.7 },
  ],
  anthropic: [
    { name: 'model', type: 'select', required: true, options: ['claude-sonnet-4-20250514', 'claude-3-opus', 'claude-3-haiku'] },
    { name: 'systemPrompt', type: 'textarea', required: false },
    { name: 'maxTokens', type: 'number', required: true, default: 4096 },
  ],
  agno: [
    { name: 'agentId', type: 'select', required: false, loadOptions: 'fetchAgents' },
    { name: 'teamId', type: 'select', required: false, loadOptions: 'fetchTeams' },
    { name: 'timeout', type: 'number', required: false, default: 60 },
  ],
  custom: [
    { name: 'requestTemplate', type: 'json-editor', required: true },
    { name: 'responseContentPath', type: 'text', required: true, placeholder: '$.response.text' },
    { name: 'authHeader', type: 'text', required: false },
  ],
};
```

### ProviderList Component

List of configured providers with health status.

```tsx
interface ProviderListProps {
  onSelect?: (provider: Provider) => void;
  onEdit?: (provider: Provider) => void;
  onDelete?: (provider: Provider) => void;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Agent Providers                                              [+ Add Provider]│
├─────────────────────────────────────────────────────────────────────────────┤
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ ● OpenAI Production          openai       gpt-4o                        │ │
│ │   api.openai.com             ✓ Healthy    Last check: 2 min ago         │ │
│ │   Used by: wa-main, wa-support                    [Test] [Edit] [Delete]│ │
│ ├─────────────────────────────────────────────────────────────────────────┤ │
│ │ ● Agno Platform              agno         team: support-agents          │ │
│ │   agents.automagik.ai        ✓ Healthy    Last check: 5 min ago         │ │
│ │   Used by: discord-bot                            [Test] [Edit] [Delete]│ │
│ ├─────────────────────────────────────────────────────────────────────────┤ │
│ │ ○ Claude Backup              anthropic    claude-sonnet-4-20250514               │ │
│ │   api.anthropic.com          ⚠ Unhealthy  Error: Invalid API key        │ │
│ │   Not in use                                      [Test] [Edit] [Delete]│ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Access Rules Management

### AccessRulesManager Component

Full CRUD interface for access rules.

```tsx
interface AccessRulesManagerProps {
  instanceFilter?: string;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Access Rules                                                   [+ Add Rule] │
├─────────────────────────────────────────────────────────────────────────────┤
│ Filter: [All Instances ▼] [All Types ▼]                      [Search...]   │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ Global Rules (apply to all instances)                                        │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ ✓ ALLOW   +1555*               All US numbers              [Edit] [Del] │ │
│ │ ✗ BLOCK   +1900*               Premium rate numbers        [Edit] [Del] │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│                                                                              │
│ wa-main                                                                      │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ ✓ ALLOW   +15551234567         John Doe (VIP)              [Edit] [Del] │ │
│ │ ✗ BLOCK   +15559876543         Spam caller                 [Edit] [Del] │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│                                                                              │
│ discord-bot                                                                  │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ ✓ ALLOW   123456789012345678   Admin user                  [Edit] [Del] │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────────┘
```

### AccessRuleForm Component

Create/edit access rule.

```tsx
interface AccessRuleFormProps {
  rule?: AccessRule;
  instanceId?: string;
  onSubmit: (rule: AccessRule) => Promise<void>;
  onCancel: () => void;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Add Access Rule                                                   [X Close] │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ Rule Type *                                                                  │
│ ○ Allow - Permit messages from this contact                                  │
│ ● Block - Reject messages from this contact                                  │
│                                                                              │
│ Instance                                                                     │
│ [All Instances (Global) ▼]                                                   │
│                                                                              │
│ Phone/User Pattern *                                                         │
│ [+1555*                                                                ]    │
│ ℹ Use * as wildcard. Example: +1555* matches all numbers starting with +1555 │
│                                                                              │
│ Description                                                                  │
│ [Block all 555 area code numbers                                        ]   │
│                                                                              │
│                                                      [Cancel] [Save Rule]   │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## User Merge Flow

### UserMergeDialog Component

Merge two user identities into one person.

```tsx
interface UserMergeDialogProps {
  sourceUser: Person;
  targetUser?: Person;  // If not provided, shows search
  onMerge: (sourceId: string, targetId: string) => Promise<void>;
  onCancel: () => void;
}
```

**Layout - Step 1 (Select Target):**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Merge User                                                        [X Close] │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ Source User (will be merged)                                                 │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ 👤 John Doe                                                              │ │
│ │    📱 +1 555-123-4567 (WhatsApp)                                         │ │
│ │    💬 50 messages                                                        │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│                                                                              │
│ Select Target User (will be kept)                                            │
│ [Search by name, phone, or email...                                     ]   │
│                                                                              │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ 👤 John D.                   📱 +1 555-987-6543    💬 120 messages      │ │
│ ├─────────────────────────────────────────────────────────────────────────┤ │
│ │ 👤 Johnny Doe                🎮 johnny#1234        💬 45 messages       │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
```

**Layout - Step 2 (Confirm):**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Confirm Merge                                                     [X Close] │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ ⚠️ This action cannot be undone                                              │
│                                                                              │
│ Merging:                                                                     │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ 👤 John Doe                                                              │ │
│ │    📱 +1 555-123-4567 (WhatsApp)                                         │ │
│ │    💬 50 messages                                                        │ │
│ │                          ───────▶                                        │ │
│ │ 👤 John D.                                                               │ │
│ │    📱 +1 555-987-6543 (WhatsApp)                                         │ │
│ │    🎮 johnny#1234 (Discord)                                              │ │
│ │    💬 120 messages                                                       │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│                                                                              │
│ After merge:                                                                 │
│ • "John Doe" user will be deleted                                            │
│ • All identities will belong to "John D."                                    │
│ • Combined: 170 messages, 2 channels                                         │
│                                                                              │
│ Reason (optional):                                                           │
│ [Same person, different phone number                                    ]   │
│                                                                              │
│                                               [Cancel] [Confirm Merge]      │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Settings History Viewer

### SettingHistoryViewer Component

View change history for a setting with diff visualization.

```tsx
interface SettingHistoryViewerProps {
  settingKey: string;
  limit?: number;
}
```

**Layout:**
```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Change History: groq_api_key                                      [X Close] │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ Current Value: gsk_****************************abc1                          │
│                                                                              │
│ ─────────────────────────────────────────────────────────────────────────── │
│                                                                              │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ Jan 29, 2025 12:34 PM                                                   │ │
│ │ Changed by: admin (via UI)                                               │ │
│ │ Reason: "Updated to new API key"                                         │ │
│ │ ─ gsk_****************************xyz9                                   │ │
│ │ + gsk_****************************abc1                                   │ │
│ ├─────────────────────────────────────────────────────────────────────────┤ │
│ │ Jan 15, 2025 3:22 PM                                                    │ │
│ │ Changed by: system (via CLI)                                             │ │
│ │ ─ (not set)                                                              │ │
│ │ + gsk_****************************xyz9                                   │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
│                                                                              │
│                              [< Prev] Page 1 of 1 [Next >]                  │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Common Patterns

### Loading States

All components should implement consistent loading states:

```tsx
// Skeleton loading
<Skeleton className="h-[200px] w-full" />

// Spinner for actions
<Button disabled={isLoading}>
  {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
  Save
</Button>

// Progress bar for batch operations
<Progress value={progress} className="w-full" />
```

### Error States

```tsx
// Inline error
<Alert variant="destructive">
  <AlertCircle className="h-4 w-4" />
  <AlertTitle>Error</AlertTitle>
  <AlertDescription>{error.message}</AlertDescription>
</Alert>

// Toast for transient errors
toast.error("Failed to save", {
  description: error.message,
  action: {
    label: "Retry",
    onClick: () => retry(),
  },
});
```

### Empty States

```tsx
<div className="flex flex-col items-center justify-center py-12 text-center">
  <Inbox className="h-12 w-12 text-muted-foreground mb-4" />
  <h3 className="text-lg font-semibold">No batch jobs</h3>
  <p className="text-sm text-muted-foreground mb-4">
    Get started by creating a media reprocessing job.
  </p>
  <Button onClick={onCreateJob}>
    <Plus className="mr-2 h-4 w-4" />
    New Batch Job
  </Button>
</div>
```

### Confirmation Dialogs

```tsx
<AlertDialog>
  <AlertDialogTrigger asChild>
    <Button variant="destructive">Delete</Button>
  </AlertDialogTrigger>
  <AlertDialogContent>
    <AlertDialogHeader>
      <AlertDialogTitle>Are you sure?</AlertDialogTitle>
      <AlertDialogDescription>
        This action cannot be undone. This will permanently delete the
        provider and remove it from all instances.
      </AlertDialogDescription>
    </AlertDialogHeader>
    <AlertDialogFooter>
      <AlertDialogCancel>Cancel</AlertDialogCancel>
      <AlertDialogAction onClick={onConfirm}>
        Delete
      </AlertDialogAction>
    </AlertDialogFooter>
  </AlertDialogContent>
</AlertDialog>
```

---

## API Integration Patterns

### React Query Setup

```typescript
// packages/ui/src/lib/query-client.ts

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,        // 30 seconds
      refetchOnWindowFocus: false,
      retry: 1,
    },
    mutations: {
      onError: (error) => {
        toast.error("Operation failed", {
          description: error.message,
        });
      },
    },
  },
});
```

### Optimistic Updates

```typescript
const deleteMutation = useMutation({
  mutationFn: (id: string) => api.providers.delete(id),
  onMutate: async (id) => {
    // Cancel outgoing refetches
    await queryClient.cancelQueries({ queryKey: ['providers'] });

    // Snapshot previous value
    const previous = queryClient.getQueryData(['providers']);

    // Optimistically update
    queryClient.setQueryData(['providers'], (old: Provider[]) =>
      old.filter((p) => p.id !== id)
    );

    return { previous };
  },
  onError: (err, id, context) => {
    // Rollback on error
    queryClient.setQueryData(['providers'], context?.previous);
  },
  onSettled: () => {
    // Refetch after mutation
    queryClient.invalidateQueries({ queryKey: ['providers'] });
  },
});
```

### Real-time Updates via WebSocket

```typescript
// packages/ui/src/hooks/useWebSocketUpdates.ts

export function useWebSocketUpdates<T>(
  endpoint: string,
  queryKey: string[],
  transform?: (data: unknown) => T
) {
  const queryClient = useQueryClient();

  useEffect(() => {
    const ws = new WebSocket(`${getWsUrl()}${endpoint}`);

    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);
      const transformed = transform ? transform(data) : data;

      // Update query cache
      queryClient.setQueryData(queryKey, (old: T[] | undefined) => {
        if (!old) return [transformed];
        // Merge or update based on your needs
        return [...old, transformed];
      });
    };

    return () => ws.close();
  }, [endpoint, queryKey, transform, queryClient]);
}
```
