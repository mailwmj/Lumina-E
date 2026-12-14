import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const LEGACY_LUCIDE_IMPORTS = [
  'src/components/beui/agents/agent-activity/activity-row.tsx',
  'src/components/beui/agents/agent-activity/index.tsx',
  'src/components/beui/agents/approval-card/index.tsx',
  'src/components/beui/agents/image-generation.tsx',
  'src/components/beui/agents/message-bubble.tsx',
  'src/components/beui/agents/prompt-input.tsx',
  'src/components/beui/motion/button/stateful.tsx',
  'src/components/beui/motion/select.tsx',
  'src/features/agent/ui/AgentComposer.tsx',
  'src/features/agent/ui/AgentConversation.tsx',
  'src/features/agent/ui/AgentImageGrid.tsx',
  'src/features/agent/ui/AgentPanel.tsx',
  'src/features/agent/ui/AgentRefChips.tsx',
  'src/features/agent/ui/ModelPickers.tsx',
  'src/features/agent/ui/ThreadSwitcher.tsx',
  'src/features/canvas/ui/MultiSelectionActionToolbar.tsx',
  'src/features/canvas/ui/NodeActionToolbar.tsx',
];
const LEGACY_UI_TO_COMMANDS = [
  'src/components/TitleBar.tsx',
  'src/features/agent/ui/AgentImageGrid.tsx',
  'src/features/canvas/nodes/ImageEditNode.tsx',
  'src/features/canvas/nodes/SD2AudioUploadNode.tsx',
  'src/features/canvas/nodes/SD2VideoUploadNode.tsx',
  'src/features/canvas/nodes/StoryboardGenNode.tsx',
  'src/features/canvas/nodes/StoryboardNode.tsx',
  'src/features/canvas/nodes/TextAnnotationNode.tsx',
  'src/features/canvas/nodes/TextGenerationNode.tsx',
  'src/features/canvas/nodes/VideoGenNode.tsx',
  'src/features/canvas/ui/Model3DViewerModal.tsx',
  'src/features/canvas/ui/MultiSelectionActionToolbar.tsx',
  'src/features/canvas/ui/NodeActionToolbar.tsx',
  'src/features/canvas/ui/NodeToolDialog.tsx',
];

const UI_LAYER = /^src\/(components\/|features\/[^/]+\/(ui|nodes)\/)/;
const CANVAS = /^src\/features\/canvas\//;
const notTests = ['**/*.test.*', '**/__tests__/**'];

const LUCIDE = { name: 'lucide-react', message: 'Use Hugeicons via @/components/ui/icons.' };
const COMMANDS = {
  regex: '(^@tauri-apps/|^@/commands/)',
  allowTypeImports: true,
  message: 'UI goes through stores/application services, not Tauri or @/commands directly.',
};
const AGENT = {
  regex: '(^@/features/agent/|/features/agent/|^\\.\\./agent/|^\\.\\./\\.\\./agent/)',
  message: 'Canvas must not depend on the built-in Agent: emit canvasEventBus events or read application/agentCanvasIndex.',
};

const EXTERNAL_BRIDGE = {
  regex: '(^|/)canvas-agent/infrastructure/',
  message: 'Use the in-process canvas application services.',
};
const restrict = (paths, patterns) => ({
  'no-restricted-imports': ['error', { paths: [...paths, '@tauri-apps/plugin-http'], patterns }],
});

// Language toggles are the only places allowed to branch on the UI language.
const LANGUAGE_SWITCHERS = ['src/components/TitleBar.tsx', 'src/features/settings/CanvasAppearanceSettings.tsx'];
const NO_LOCALE_BRANCHING = {
  'no-restricted-syntax': ['error',
    {
      selector: "CallExpression[callee.property.name='startsWith'][arguments.0.value=/^(zh|en)/]",
      message: 'Put locale-specific wording/units in zh.json and en.json (or use Intl with i18n.language) instead of branching on the language.',
    },
    {
      selector: "BinaryExpression[operator=/^[!=]==?$/][right.value=/^(zh|en)(-|$)/]",
      message: 'Put locale-specific wording/units in zh.json and en.json (or use Intl with i18n.language) instead of branching on the language.',
    },
  ],
};

const legacyFiles = [...new Set([...LEGACY_LUCIDE_IMPORTS, ...LEGACY_UI_TO_COMMANDS])];

export default [
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      'no-console': 'warn',
      // Disable rules that conflict with TypeScript or cause errors
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      'prefer-const': 'off',
    },
  },
  {
    // The logger transport is the one sanctioned console sink.
    files: ['src/lib/logger/transport.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['src/features/agent/**/*.{ts,tsx}'],
    ignores: notTests,
    rules: {
      'no-restricted-globals': ['error', {
        globals: ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'],
        checkGlobalObject: true,
      }],
    },
  },
  { files: ['src/**/*.{ts,tsx}'], ignores: notTests, rules: restrict([LUCIDE], []) },
  { files: ['src/components/**/*.{ts,tsx}', 'src/features/*/ui/**/*.{ts,tsx}', 'src/features/*/nodes/**/*.{ts,tsx}'], ignores: notTests, rules: restrict([LUCIDE], [COMMANDS]) },
  { files: ['src/features/agent/**/*.{ts,tsx}'], ignores: notTests, rules: restrict([LUCIDE], [EXTERNAL_BRIDGE]) },
  { files: ['src/features/agent/{ui,nodes}/**/*.{ts,tsx}'], ignores: notTests, rules: restrict([LUCIDE], [COMMANDS, EXTERNAL_BRIDGE]) },
  { files: ['src/features/canvas/**/*.{ts,tsx}'], ignores: notTests, rules: restrict([LUCIDE], [AGENT]) },
  { files: ['src/features/canvas/ui/**/*.{ts,tsx}', 'src/features/canvas/nodes/**/*.{ts,tsx}'], ignores: notTests, rules: restrict([LUCIDE], [COMMANDS, AGENT]) },
  { files: ['src/**/*.{ts,tsx}'], ignores: [...notTests, ...LANGUAGE_SWITCHERS, 'src/i18n/**'], rules: NO_LOCALE_BRANCHING },
  ...legacyFiles.map((file) => ({
    files: [file],
    rules: restrict(
      LEGACY_LUCIDE_IMPORTS.includes(file) ? [] : [LUCIDE],
      [
        ...(UI_LAYER.test(file) && !LEGACY_UI_TO_COMMANDS.includes(file) ? [COMMANDS] : []),
        ...(CANVAS.test(file) ? [AGENT] : []),
        ...(file.startsWith('src/features/agent/') ? [EXTERNAL_BRIDGE] : []),
      ],
    ),
  })),
  {
    ignores: ['dist/**', 'node_modules/**', 'src-tauri/target/**', 'src/lib/logger/__tests__/**', 'canvas-agent/**', 'designs/**', 'reference/**', 'tmp/**', '.reports/**'],
  },
];
