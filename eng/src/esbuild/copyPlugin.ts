/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.md in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { type Plugin } from 'esbuild';
import { type Stats } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';

export interface CopyAsset {
    /** Source directory, relative to esbuild's absWorkingDir (or the current working directory). */
    from: string;
    /** Destination directory, relative to esbuild's outdir (or the directory containing outfile). */
    to: string;
    /** Globs relative to from. Defaults to all files recursively; matching files retain their relative paths. */
    include?: string | string[];
    /** Globs relative to from that are not copied. Excluding a directory also excludes everything beneath it. */
    exclude?: string | string[];
    /**
     * Decides whether each matched, non-excluded file is copied. Receives the path relative to from (using
     * forward slashes) and the absolute source path. Errors fail the build.
     */
    filter?: (relativePath: string, source: string) => boolean | Promise<boolean>;
    /**
     * POSIX destination permissions: an exact mode or a callback transforming the current permission bits.
     * Ignored on Windows.
     */
    mode?: number | ((currentMode: number) => number);
    /**
     * Removes stale files from the destination when every build starts, before any copies. `true` removes the whole
     * destination directory; a callback removes only existing destination files for which it returns true.
     * The destination must be inside esbuild's outdir (or the directory containing outfile).
     */
    clean?: boolean | ((relativePath: string) => boolean);
    /**
     * Rewrites each matched file's contents before writing it to the destination.
     * Contents are a Node.js Buffer at runtime; the public type avoids requiring Node.js types.
     */
    transform?: (contents: Uint8Array, file: CopyTransformFile) => CopyTransformResult | Promise<CopyTransformResult>;
}

export interface CopyTransformFile {
    /** Path relative to the asset's from and to directories, using forward slashes. */
    relativePath: string;
    /** Absolute source path. */
    source: string;
    /** Absolute destination path. */
    destination: string;
}

export type CopyTransformResult = string | Uint8Array;

export interface CopyPluginOptions {
    assets: CopyAsset[];
}

interface ResolvedCopyAsset extends CopyAsset {
    include: string | string[];
}

/**
 * Copies assets after every build using Node.js glob and filesystem APIs.
 * Does not independently watch assets. Previously copied files are removed only for assets with `clean`.
 */
export function copyPlugin(options: CopyPluginOptions): Plugin {
    return {
        name: 'copy-assets',
        setup(build) {
            const workingDir = path.resolve(build.initialOptions.absWorkingDir ?? process.cwd());
            const { outdir, outfile } = build.initialOptions;
            let outputDir: string | undefined;

            if (outdir !== undefined) {
                outputDir = path.resolve(workingDir, outdir);
            } else if (outfile !== undefined) {
                outputDir = path.dirname(path.resolve(workingDir, outfile));
            }

            const outputFile = outfile === undefined ? undefined : path.resolve(workingDir, outfile);
            const assets = options.assets.map(asset => resolveAsset(asset, workingDir, outputDir, outputFile));
            let cleanFailed = false;

            // esbuild finishes every plugin's start callbacks before building, and end callbacks run afterward,
            // so cleaning cannot remove output copied by this or any other copyPlugin instance.
            build.onStart(async () => {
                cleanFailed = false;

                try {
                    for (const asset of assets) {
                        // resolveAsset requires an output directory for cleaned assets.
                        if (asset.clean && outputDir !== undefined) {
                            await cleanDestination(asset, outputDir, outputFile);
                        }
                    }
                } catch (error) {
                    cleanFailed = true;
                    throw error;
                }
            });

            build.onEnd(async () => {
                // esbuild still runs end callbacks when a start callback fails; never copy into a rejected destination.
                if (cleanFailed) {
                    return;
                }

                const warnings: { text: string }[] = [];

                for (const asset of assets) {
                    const copied = await copyAsset(asset);

                    if (!copied) {
                        warnings.push({
                            text: `copyPlugin: No files matched ${JSON.stringify(asset.include)} in ${asset.from}.`,
                        });
                    }
                }

                return { warnings };
            });
        },
    };
}

function resolveAsset(
    asset: CopyAsset,
    workingDir: string,
    outputDir: string | undefined,
    outputFile: string | undefined,
): ResolvedCopyAsset {
    if (!asset.from || !asset.to) {
        throw new Error('copyPlugin requires non-empty source and destination directories.');
    }

    if (!path.isAbsolute(asset.to) && outputDir === undefined) {
        throw new Error('copyPlugin requires outdir or outfile for relative destinations.');
    }

    if (asset.mode !== undefined && typeof asset.mode !== 'function') {
        validateMode(asset.mode);
    }

    if (asset.transform !== undefined && typeof asset.transform !== 'function') {
        throw new Error('copyPlugin transform must be a function.');
    }

    if (asset.filter !== undefined && typeof asset.filter !== 'function') {
        throw new Error('copyPlugin filter must be a function.');
    }

    const resolved: ResolvedCopyAsset = {
        from: path.resolve(workingDir, asset.from),
        to: path.resolve(outputDir ?? workingDir, asset.to),
        include: asset.include ?? '**/*',
        exclude: asset.exclude,
        filter: asset.filter,
        mode: asset.mode,
        clean: asset.clean,
        transform: asset.transform,
    };

    if (resolved.clean !== undefined && typeof resolved.clean !== 'boolean' && typeof resolved.clean !== 'function') {
        throw new Error('copyPlugin clean must be a boolean or a function.');
    }

    if (resolved.clean) {
        if (outputDir === undefined) {
            throw new Error('copyPlugin clean requires outdir or outfile.');
        }

        validateCleanDestination(resolved.to, resolved.from, outputDir);

        if (outputFile !== undefined && isWithin(resolved.to, outputFile)) {
            throw new Error(`copyPlugin clean destination must not contain the build output file: ${resolved.to}`);
        }
    }

    return resolved;
}

function validateCleanDestination(destination: string, source: string, outputDir: string): void {
    // path.relative also handles platform case-insensitivity when detecting the output directory itself.
    if (path.relative(outputDir, destination) === '' || !isWithin(outputDir, destination)) {
        throw new Error(`copyPlugin clean destination must be inside the build output directory: ${destination}`);
    }

    if (isWithin(destination, source)) {
        throw new Error(`copyPlugin clean destination must not contain the source directory: ${destination}`);
    }
}

async function cleanDestination(asset: ResolvedCopyAsset, outputDir: string, outputFile: string | undefined): Promise<void> {
    // Re-check resolved paths so links cannot redirect deletion or later copies outside the output directory,
    // into the source, or onto the output file. Missing destinations are checked through their existing ancestors.
    const destination = await resolveLinks(asset.to);
    validateCleanDestination(destination, await resolveLinks(asset.from), await resolveLinks(outputDir));

    if (outputFile !== undefined && isWithin(destination, await resolveLinks(outputFile))) {
        throw new Error(`copyPlugin clean destination must not contain the build output file: ${asset.to}`);
    }

    if (asset.clean === true) {
        await fs.rm(asset.to, { recursive: true, force: true });
    } else if (typeof asset.clean === 'function') {
        await removeMatchingFiles(asset.to, '', asset.clean);
    }
}

async function resolveLinks(file: string): Promise<string> {
    const resolved = await realpathOrUndefined(file);
    if (resolved !== undefined) {
        return resolved;
    }

    const parent = path.dirname(file);
    return parent === file ? file : path.join(await resolveLinks(parent), path.basename(file));
}

async function removeMatchingFiles(directory: string, relativeDirectory: string, predicate: (relativePath: string) => boolean): Promise<void> {
    let entries;
    try {
        entries = await fs.readdir(path.join(directory, relativeDirectory), { withFileTypes: true });
    } catch (error) {
        // Another copyPlugin instance may concurrently remove the directory while cleaning.
        if (isNotFound(error)) {
            return;
        }
        throw error;
    }

    for (const entry of entries) {
        const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;

        if (entry.isDirectory()) {
            await removeMatchingFiles(directory, relative, predicate);
        } else if (predicate(relative)) {
            // Links are removed without being followed.
            await fs.rm(path.join(directory, relative), { force: true });
        }
    }
}

async function realpathOrUndefined(file: string): Promise<string | undefined> {
    try {
        return await fs.realpath(file);
    } catch (error) {
        if (isNotFound(error)) {
            return undefined;
        }
        throw error;
    }
}

function isNotFound(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function copyAsset(asset: ResolvedCopyAsset): Promise<boolean> {
    // Finish globbing before writes so newly copied files cannot become source matches.
    const files: string[] = [];
    for await (const file of fs.glob(asset.include, { cwd: asset.from })) {
        files.push(file);
    }

    const excluded = new Set<string>();
    if (asset.exclude !== undefined) {
        for await (const file of fs.glob(asset.exclude, { cwd: asset.from })) {
            excluded.add(path.resolve(asset.from, file));
        }
    }

    const destinationIsNested = path.relative(asset.from, asset.to) !== ''
        && isWithin(asset.from, asset.to);
    let copied = false;

    for (const file of files) {
        const source = path.resolve(asset.from, file);

        if (!isWithin(asset.from, source)) {
            throw new Error(`copyPlugin pattern matched outside the source directory: ${source}`);
        }

        if (destinationIsNested && isWithin(asset.to, source)) {
            continue;
        }

        if (isExcluded(excluded, asset.from, source)) {
            continue;
        }

        const sourceStats = await fs.stat(source);
        if (!sourceStats.isFile()) {
            continue;
        }

        const relative = path.relative(asset.from, source);
        const destination = path.join(asset.to, relative);

        if (asset.filter) {
            const keep = await asset.filter(relative.split(path.sep).join('/'), source);
            if (typeof keep !== 'boolean') {
                throw new Error(`copyPlugin filter must return a boolean: ${source}`);
            }
            if (!keep) {
                continue;
            }
        }

        await fs.mkdir(path.dirname(destination), { recursive: true });

        if (asset.transform) {
            await writeTransformed(asset.transform, source, destination, relative, sourceStats);
        } else {
            await fs.copyFile(source, destination);
        }

        await setDestinationMode(destination, sourceStats, asset.mode);

        copied = true;
    }

    return copied;
}

function isExcluded(excluded: Set<string>, sourceDir: string, source: string): boolean {
    // Check the file and each ancestor below the source directory, so excluded directories exclude their contents.
    for (let current = source; isWithin(sourceDir, current) && current !== sourceDir; current = path.dirname(current)) {
        if (excluded.has(current)) {
            return true;
        }
    }

    return false;
}

async function writeTransformed(
    transform: NonNullable<CopyAsset['transform']>,
    source: string,
    destination: string,
    relative: string,
    sourceStats: Stats,
): Promise<void> {
    const destinationStats = await fs.stat(destination).catch(() => undefined);
    if (sourceStats.dev === destinationStats?.dev && sourceStats.ino === destinationStats.ino) {
        throw new Error(`copyPlugin cannot transform a file onto its own source: ${destination}`);
    }

    const contents = await transform(await fs.readFile(source), {
        relativePath: relative.split(path.sep).join('/'),
        source,
        destination,
    });

    if (typeof contents !== 'string' && !(contents instanceof Uint8Array)) {
        throw new Error(`copyPlugin transform must return a string or Uint8Array: ${source}`);
    }

    await fs.writeFile(destination, contents);

    if (process.platform !== 'win32') {
        // Match copyFile, which applies source permissions even to existing destinations.
        await fs.chmod(destination, sourceStats.mode & 0o7777);
    }
}

async function setDestinationMode(destination: string, sourceStats: Stats, mode: CopyAsset['mode']): Promise<void> {
    if (mode === undefined || process.platform === 'win32') {
        return;
    }

    const destinationStats = await fs.stat(destination);
    if (sourceStats.dev === destinationStats.dev && sourceStats.ino === destinationStats.ino) {
        throw new Error(
            `copyPlugin cannot override permissions when source and destination refer to the same file: ${destination}`,
        );
    }

    const permissions = typeof mode === 'function'
        ? mode(destinationStats.mode & 0o7777)
        : mode;

    validateMode(permissions);
    await fs.chmod(destination, permissions);
}

function validateMode(mode: unknown): asserts mode is number {
    if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
        throw new Error('copyPlugin mode must be an integer between 0 and 0o7777.');
    }
}

function isWithin(directory: string, file: string): boolean {
    const relative = path.relative(directory, file);

    return relative === ''
        || (
            relative !== '..'
            && !relative.startsWith(`..${path.sep}`)
            && !path.isAbsolute(relative)
        );
}
