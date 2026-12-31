#!/usr/bin/env node
/**
 * ETERNA B2 — 钉版补丁应用脚本
 * 目标包：@deepseek-ai/dsh-attachment-local@0.3.0-rc.2
 * 目标文件：lib/index.js
 *
 * 背景（docs/design/83 §21 / 84 共享根模式与附件库私有边界）：
 *   上游 ensureDurableHome() 经 ensureDurableDirectory() 无条件 chmod(home, 0o700)，
 *   而 home 是 resolveDshHome() 得到的共享根 /data（或测试夹具根）。首笔附件上传会把
 *   已存在的 /data 从 0711 收紧成 0700，导致非 root 租户账号无法进入 /data/workspaces。
 *
 * 补丁语义（仅改 ensureDurableHome）：
 *   - 已存在的 home：只做目录 mkdir(recursive) + 父目录链 syncDirectory，不再 chmod；
 *   - 本进程新建的 home：仍设 0700（mkdir mode 0o700 + chmod 0700，与上游一致）；
 *   - ensureDurableDirectory 对 /data/attachments/v1 私有目录（含 tmp/）的 0700 不变；
 *   - 对象 0400、durableHomes 缓存、寻址、attachment_owners、会话日志路径、缓存与回滚均不变。
 *
 * 用法：
 *   node patches/apply-dsh-attachment-local-shared-root.mjs <目标 lib/index.js 路径>
 *   node patches/apply-dsh-attachment-local-shared-root.mjs <目标 lib/index.js 路径> --check
 *
 * 行为：
 *   - 原始 sha256 必须等于 ORIGINAL_SHA256，否则失败（非 0 退出，不改文件）；
 *   - 已应用（sha256 === PATCHED_SHA256 且含补丁标记）则校验后幂等成功；
 *   - 应用后写入确定性内容并校验 sha256 === PATCHED_SHA256，打印新旧 sha256；
 *   - 任何校验/写入失败均非 0 退出（构建/启动脚本按失败处理）。
 */
import { createHash } from "node:crypto";
import { chmod, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";

export const PACKAGE_NAME = "@deepseek-ai/dsh-attachment-local";
export const PACKAGE_VERSION = "0.3.0-rc.2";
export const ORIGINAL_SHA256 = "8eae0130e2c3f36352f3ce1aaeaed49c04886d9f77528d399612eafb06108fa9";
export const PATCHED_SHA256 = "383bc7cefc22b1ee154f32958c1f2d5915fa30f756598559d7f9d90b9fccb882";
export const PATCH_MARKER =
	"/* ETERNA-B2-PATCH: shared-root preserve existing DSH_HOME mode; only chmod a home created by this process */";

export const ORIGINAL_FUNCTION = `async function ensureDurableHome(path) {
	const home = resolve(path);
	if (!durableHomes.has(home)) {
		await ensureDurableDirectory(home, parse(home).root);
		durableHomes.add(home);
	}
	return home;
}`;

export const PATCHED_FUNCTION = `${PATCH_MARKER}
async function ensureDurableHome(path) {
	const home = resolve(path);
	if (!durableHomes.has(home)) {
		const created = (await mkdir(home, {
			recursive: true,
			mode: 448
		})) !== void 0;
		if (created) {
			await chmod(home, 448);
		}
		const stop = parse(home).root;
		let level = home;
		while (level !== stop) {
			const parent = dirname(level);
			await syncDirectory(parent);
			/* v8 ignore next -- filesystem-root guard: callers pass a boundary that is an ancestor of path, so the walk reaches it first. */
			if (parent === level) break;
			level = parent;
		}
		durableHomes.add(home);
	}
	return home;
}`;

function sha256(content) {
	return createHash("sha256").update(content).digest("hex");
}

function countOccurrences(haystack, needle) {
	let count = 0;
	let index = 0;
	for (;;) {
		const found = haystack.indexOf(needle, index);
		if (found === -1) return count;
		count += 1;
		index = found + needle.length;
	}
}

/**
 * 校验内容是否为已打补丁版本；返回 { ok, reason }。
 * @param {string} content
 */
export function verifyPatchedContent(content) {
	if (sha256(content) !== PATCHED_SHA256) {
		return { ok: false, reason: `sha256 ${sha256(content)} != expected patched ${PATCHED_SHA256}` };
	}
	if (!content.includes(PATCH_MARKER)) {
		return { ok: false, reason: "patched sha256 matched but ETERNA-B2-PATCH marker missing" };
	}
	if (countOccurrences(content, PATCHED_FUNCTION) !== 1) {
		return { ok: false, reason: "patched ensureDurableHome block not found exactly once" };
	}
	if (content.includes(ORIGINAL_FUNCTION)) {
		return { ok: false, reason: "original ensureDurableHome block still present in patched content" };
	}
	return { ok: true };
}

/**
 * 从原始内容生成补丁内容；仅接受原始 sha256，并校验替换次数与新 sha256。
 * @param {string} source
 */
export function buildPatchedContent(source) {
	const originalHash = sha256(source);
	if (originalHash !== ORIGINAL_SHA256) {
		throw new Error(`unexpected original sha256 ${originalHash} (expected ${ORIGINAL_SHA256})`);
	}
	const matches = countOccurrences(source, ORIGINAL_FUNCTION);
	if (matches !== 1) {
		throw new Error(`original ensureDurableHome block matched ${matches} times (expected exactly 1)`);
	}
	const patched = source.replace(ORIGINAL_FUNCTION, PATCHED_FUNCTION);
	const patchedHash = sha256(patched);
	if (patchedHash !== PATCHED_SHA256) {
		throw new Error(`patched output sha256 ${patchedHash} != expected ${PATCHED_SHA256}`);
	}
	const verified = verifyPatchedContent(patched);
	if (!verified.ok) {
		throw new Error(`patched output failed verification: ${verified.reason}`);
	}
	return patched;
}

async function resolveTargetPath(rawPath) {
	let resolved;
	try {
		resolved = await realpath(rawPath);
	} catch (error) {
		throw new Error(`target not readable: ${rawPath} (${error?.code ?? error?.message ?? error})`);
	}
	const info = await stat(resolved);
	if (!info.isFile()) {
		throw new Error(`target is not a regular file: ${resolved}`);
	}
	return { path: resolved, mode: info.mode & 0o7777 };
}

async function atomicWrite(targetPath, mode, content) {
	const tmpPath = join(dirname(targetPath), `.${Date.now()}-${process.pid}.eterna-b2-patch.tmp`);
	try {
		await writeFile(tmpPath, content, { encoding: "utf8", mode });
		await chmod(tmpPath, mode);
		await rename(tmpPath, targetPath);
	} catch (error) {
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
}

async function main(argv) {
	const args = argv.slice(2);
	const checkOnly = args.includes("--check");
	const positional = args.filter((arg) => arg !== "--check");
	if (positional.length !== 1 || positional[0].startsWith("--")) {
		console.error(
			"[patch] usage: node patches/apply-dsh-attachment-local-shared-root.mjs <lib/index.js> [--check]",
		);
		return 2;
	}
	const label = `${PACKAGE_NAME}@${PACKAGE_VERSION}`;
	const { path: targetPath, mode } = await resolveTargetPath(positional[0]);
	const current = await readFile(targetPath, "utf8");
	const currentHash = sha256(current);

	if (currentHash === PATCHED_SHA256) {
		const verified = verifyPatchedContent(current);
		if (!verified.ok) {
			console.error(`[patch] FATAL ${label} ${targetPath}: ${verified.reason}`);
			return 1;
		}
		const label = checkOnly ? "check OK" : "already applied";
		console.log(`[patch] ${label}: ${PACKAGE_NAME}@${PACKAGE_VERSION} shared-root sha256=${PATCHED_SHA256} (${targetPath})`);
		return 0;
	}

	if (checkOnly) {
		const detail = currentHash === ORIGINAL_SHA256 ? "original (unpatched)" : `unknown (${currentHash})`;
		console.error(
			`[patch] FATAL ${label} ${targetPath}: patch check failed, file is ${detail}; expected ${PATCHED_SHA256}`,
		);
		return 1;
	}

	let patched;
	try {
		patched = buildPatchedContent(current);
	} catch (error) {
		console.error(`[patch] FATAL ${label} ${targetPath}: ${error?.message ?? error}`);
		return 1;
	}

	await atomicWrite(targetPath, mode, patched);
	const written = await readFile(targetPath, "utf8");
	const verified = verifyPatchedContent(written);
	if (!verified.ok) {
		console.error(`[patch] FATAL ${label} ${targetPath}: post-write verification failed: ${verified.reason}`);
		return 1;
	}
	console.log(
		`[patch] ${label} shared-root applied: sha256 ${currentHash} -> ${PATCHED_SHA256} (${targetPath})`,
	);
	return 0;
}

const invokedDirectly = process.argv[1] && (await realpath(process.argv[1]).catch(() => null)) === (await realpath(new URL(import.meta.url)));
if (invokedDirectly) {
	try {
		process.exitCode = await main(process.argv);
	} catch (error) {
		console.error(`[patch] FATAL ${error?.message ?? error}`);
		process.exitCode = 1;
	}
}
