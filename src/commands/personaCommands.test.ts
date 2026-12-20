import * as assert from 'assert';
import * as path from 'path';
import { runInNewContext } from 'vm';
import { buildSync } from 'esbuild';

// Exercise the registered commands and real comment parser without launching VS Code or a CLI.
const extension = buildSync({
	entryPoints: ['src/extension.ts'],
	bundle: true,
	platform: 'node',
	format: 'cjs',
	external: ['vscode', './src/services/*', './src/utils/rhizomePath'],
	write: false,
}).outputFiles[0].text;

type Command = 'redPenReview' | 'redPenReviewFile';
type Edit = { range: { start: { line: number } }; newText: string };

async function runReview(
	command: Command,
	choice: string | undefined,
	options: { start?: number; throughNewline?: boolean; changeBeforeApproval?: boolean; showHistory?: boolean } = {}
) {
	const uri = { fsPath: '/fixture/example.ts', toString: () => 'file:///fixture/example.ts' };
	const lines = Array.from({ length: 25 }, (_, i) => `const value${i + 1} = ${i + 1};`);
	const start = options.start ?? 0;
	const selection = {
		isEmpty: false,
		start: { line: start, character: 0 },
		end: options.throughNewline ? { line: start + 1, character: 0 }
			: { line: start + 1, character: lines[start + 1].length },
	};
	const document = {
		uri, fileName: uri.fsPath, languageId: 'typescript', version: 1,
		getText: (range?: unknown) => range
			? options.throughNewline ? lines[start] + '\n' : lines.slice(start, start + 2).join('\n')
			: lines.join('\n'),
	};
	const editor = { document, selection };
	const history = {
		document: { ...document, uri: { ...uri, toString: () => 'git:///fixture/example.ts?ref=HEAD' },
			getText: () => 'Historical version' },
		selection: { isEmpty: true },
	};
	const registered = new Map<string, (target?: typeof uri) => Promise<void>>();
	const applied: Edit[][] = [];
	const previews: string[] = [];
	const prompts: string[] = [];
	const warnings: string[] = [];
	const requests: string[] = [];
	const vscode = {
		Disposable: class {},
		ProgressLocation: { Notification: 1 },
		commands: { registerCommand: registered.set.bind(registered) },
		window: {
			activeTextEditor: editor,
			visibleTextEditors: options.showHistory ? [history, editor] : options.start === undefined ? [] : [editor],
			withProgress: (_: unknown, run: Function) => run({ report() {} }),
			showInformationMessage: (message: string) => {
				prompts.push(message);
				if (options.changeBeforeApproval) document.version++;
				return choice;
			},
			showWarningMessage: (message: string) => warnings.push(message),
			showTextDocument: (doc: { content?: string }) => { if (doc.content) previews.push(doc.content); },
			showErrorMessage: (message: string) => assert.fail(message),
		},
		workspace: {
			workspaceFolders: [{ uri: { fsPath: '/fixture' } }],
			fs: { readFile: () => Buffer.from(document.getText()) },
			openTextDocument: (target: unknown) => target === uri ? document : target,
			applyEdit: (edit: Map<typeof uri, Edit[]>) => { applied.push(edit.get(uri)!); return true; },
		},
		Position: function (line: number) { return { line }; },
		Range: function (start: { line: number }) { return { start }; },
		TextEdit: function (range: Edit['range'], newText: string) { return { range, newText }; },
		WorkspaceEdit: Map,
	};
	const mocks: Record<string, unknown> = {
		vscode,
		child_process: {},
		rhizomePath: { ensureLocalBinOnPath() {} },
		initService: { initializeRhizomeIfNeeded: () => true, ensureOpenAIKeyConfigured: () => true },
		rhizomeService: { getAvailablePersonas: () => new Set(['don-socratic']) },
		personaService: {
			askPersonaWithPrompt: (_name: string, _role: string, prompt: string) => {
				requests.push(prompt);
				return '// Line 1: First question?\n// Line 2: Second question?';
			},
		},
	};
	const module = { exports: {} as { activate(context: { subscriptions: unknown[] }): void } };
	runInNewContext(extension, { module, TextDecoder, require: (id: string) => mocks[path.basename(id)] });
	module.exports.activate({ subscriptions: [] });
	const handler = registered.get(`vscode-rhizome.${command}`);
	assert.ok(handler);
	await handler(command === 'redPenReviewFile' ? uri : undefined);
	return { applied, previews, prompts, requests, warnings };
}

for (const command of ['redPenReview', 'redPenReviewFile'] as const) {
	describe(command, () => {
		for (const choice of [undefined, 'Cancel', 'Show Preview', 'Insert All']) {
			it(`handles ${choice ?? 'dismissal'} without an implicit edit`, async () => {
				const { applied, previews, prompts } = await runReview(command, choice);
				assert.strictEqual(prompts.length, 1);
				assert.match(prompts[0], /Found 2 suggested comments/);
				assert.strictEqual(previews.length, choice === 'Show Preview' ? 1 : 0);
				assert.strictEqual(applied.length, choice === 'Insert All' ? 1 : 0);
				if (choice === 'Insert All') {
					assert.strictEqual(applied[0].length, 2);
					assert.match(applied[0][0].newText, /Second question/);
					assert.match(applied[0][1].newText, /First question/);
				}
			});
		}

		it('previews the actual file lines and sends only the selection', async () => {
			const { previews, requests } = await runReview(command, 'Show Preview', { start: 21 });
			assert.match(previews[0], /Line 22:\n.*First question\?\n\nconst value22 = 22;/);
			assert.match(previews[0], /Line 23:\n.*Second question\?\n\nconst value23 = 23;/);
			assert.match(requests[0], /const value22 = 22;\nconst value23 = 23;/);
			assert.doesNotMatch(requests[0], /const value(21|24) =/);
		});

		it('inserts only at the selected file lines', async () => {
			const { applied } = await runReview(command, 'Insert All', { start: 21 });
			assert.deepStrictEqual(Array.from(applied[0], edit => edit.range.start.line), [22, 21]);
		});

		it('excludes the line just after a selection ending at column zero', async () => {
			const { applied } = await runReview(command, 'Insert All', { start: 21, throughNewline: true });
			assert.deepStrictEqual(Array.from(applied[0], edit => edit.range.start.line), [21]);
		});

		it('does not apply stale positions to a changed document', async () => {
			const { applied, warnings } = await runReview(command, 'Insert All', { start: 21, changeBeforeApproval: true });
			assert.strictEqual(applied.length, 0);
			assert.strictEqual(warnings.length, 1);
		});
	});
}

it('reviews the requested file when a Git revision has the same filesystem path', async () => {
	const { applied, requests } = await runReview('redPenReviewFile', 'Insert All', { start: 21, showHistory: true });
	assert.match(requests[0], /const value22 = 22;/);
	assert.doesNotMatch(requests[0], /Historical version/);
	assert.deepStrictEqual(Array.from(applied[0], edit => edit.range.start.line), [22, 21]);
});
