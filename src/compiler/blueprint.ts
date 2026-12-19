import type {
  CompiledBlueprintScope,
  CompiledEdge,
  CompiledGate,
  CompiledStage,
  Diagnostic,
  StageRoleOverride,
} from "../contracts/index.js";
import type { ComponentResolver } from "./components.js";
import { satisfiesSemver } from "./components.js";
import {
  parseMergeGatePolicy,
  parseOutputFields,
  parseStagePromptContent,
  readSafeRelativeFile,
} from "./parser.js";
import { expandPromptTemplate } from "./templates.js";
import type {
  RawBlueprint,
  RawBlueprintStage,
  RawEdgeSpec,
  RawGate,
  RawGateOverride,
  RawPromptParamValue,
  RawSharedRef,
} from "./types.js";

interface BlueprintOverlayInput {
  readonly params?: Readonly<Record<string, Readonly<Record<string, RawPromptParamValue>>>>;
  readonly staffing?: Readonly<Record<string, string>>;
  readonly workers?: Readonly<Record<string, string>>;
  readonly gateOverrides?: Readonly<
    Record<string, Readonly<Record<string, RawGateOverride | null>>>
  >;
}

export interface BlueprintOverlayContext {
  readonly params: Readonly<Record<string, Readonly<Record<string, RawPromptParamValue>>>>;
  readonly staffing: Readonly<Record<string, string>>;
  readonly workers: Readonly<Record<string, string>>;
  readonly gateOverrides: Readonly<
    Record<string, Readonly<Record<string, RawGateOverride | null>>>
  >;
  readonly promptBaseDir: string;
  readonly fallbackBaseDir?: string;
  readonly seenStagesInImport: Set<string>;
  readonly seenLeafStagesInImport: Set<string>;
  readonly warpVersionsByUnversioned: Map<string, string>;
}

export interface CompileBlueprintParams {
  readonly rawBlueprint: RawBlueprint;
  readonly factoryRoot: string;
  readonly foremanWorker: string;
  readonly resolver: ComponentResolver;
  readonly resolveWorkerRef: (
    rawWorker: string,
    diagnosticFilePath: string,
    diagnostics: Diagnostic[],
  ) => string | undefined;
  readonly getWorkerExtendsRef: (workerName: string) => string | undefined;
  readonly checkRouterRef?: (model: string | undefined, filePath: string) => void;
  readonly diagnostics: Diagnostic[];
}

export interface CompileBlueprintResult {
  readonly blueprint?: CompiledBlueprintScope;
  readonly stageNames: ReadonlySet<string>;
}

function normalizeEdges(raw: RawEdgeSpec): readonly CompiledEdge[] {
  if (typeof raw === "string") {
    return [{ stage: raw, unconditional: true }];
  }
  return raw.map((edge) => ({
    stage: edge.stage,
    when: edge.when,
    unconditional: false,
  }));
}

function stripWarpVersion(ref: string): string {
  const m = /^(warp\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*)@[^@\s][^@\r\n]*$/.exec(
    ref,
  );
  return m ? (m[1] ?? ref) : ref;
}

function refKeyForExtends(ref: RawSharedRef): string {
  if (typeof ref === "string") {
    return ref;
  }
  const sourceStr =
    typeof ref.source === "string"
      ? ref.source
      : `${ref.source.codeForge ?? ""}:${ref.source.owner}/${ref.source.repo}@${ref.source.ref ?? ""}`;
  return `${sourceStr}:${ref.path ?? ""}:${ref.name}`;
}

function mergeBlueprintOverlays(
  base: BlueprintOverlayInput,
  override: BlueprintOverlayInput,
): BlueprintOverlayInput {
  let params: Record<string, Record<string, RawPromptParamValue>> | undefined;
  if (base.params !== undefined || override.params !== undefined) {
    params = {};
    for (const [stage, stageParams] of Object.entries(base.params ?? {})) {
      params[stage] = { ...stageParams };
    }
    for (const [stage, stageParams] of Object.entries(override.params ?? {})) {
      params[stage] = { ...(params[stage] ?? {}), ...stageParams };
    }
  }

  const staffing =
    base.staffing !== undefined || override.staffing !== undefined
      ? { ...(base.staffing ?? {}), ...(override.staffing ?? {}) }
      : undefined;

  const workers =
    base.workers !== undefined || override.workers !== undefined
      ? { ...(base.workers ?? {}), ...(override.workers ?? {}) }
      : undefined;

  let gateOverrides:
    | Record<string, Record<string, RawGateOverride | null>>
    | undefined;
  if (base.gateOverrides !== undefined || override.gateOverrides !== undefined) {
    gateOverrides = {};
    for (const [stage, gates] of Object.entries(base.gateOverrides ?? {})) {
      gateOverrides[stage] = { ...gates };
    }
    for (const [stage, gates] of Object.entries(override.gateOverrides ?? {})) {
      const target = { ...(gateOverrides[stage] ?? {}) };
      for (const [gateName, patch] of Object.entries(gates)) {
        const existing = target[gateName];
        if (patch === null) {
          target[gateName] = null;
        } else if (existing && existing !== null) {
          target[gateName] = { ...existing, ...patch };
        } else {
          target[gateName] = patch;
        }
      }
      gateOverrides[stage] = target;
    }
  }

  return {
    ...(params !== undefined ? { params } : {}),
    ...(staffing !== undefined ? { staffing } : {}),
    ...(workers !== undefined ? { workers } : {}),
    ...(gateOverrides !== undefined ? { gateOverrides } : {}),
  };
}

function normalizeNestedStaffing(
  rawStaffing: Readonly<Record<string, string>> | undefined,
  scopeStaffingKey: string,
  isNested: boolean,
): Readonly<Record<string, string>> {
  if (!rawStaffing) {
    return {};
  }
  if (!isNested) {
    return rawStaffing;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawStaffing)) {
    if (k === "foreman") {
      if (rawStaffing[scopeStaffingKey] === undefined) {
        out[scopeStaffingKey] = v;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

function stripForemanStaffing(
  rawStaffing: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawStaffing)) {
    if (k !== "foreman") {
      out[k] = v;
    }
  }
  return out;
}

function extractStageRoleOverride(
  stageDef: RawBlueprintStage,
  filePath: string,
  diagnostics: Diagnostic[],
  checkRouterRef?: (model: string | undefined, filePath: string) => void,
): StageRoleOverride | undefined {
  let model: string | undefined;
  let reasoningLevel: string | undefined;

  const rawModel = stageDef["x-turbo-model"];
  if (rawModel !== undefined && rawModel !== null) {
    if (typeof rawModel === "string" && rawModel.trim().length > 0) {
      model = rawModel.trim();
      checkRouterRef?.(model, filePath);
    } else {
      diagnostics.push({
        code: "STAGE_INVALID_ROLE_OVERRIDE",
        severity: "error",
        message: "x-turbo-model must be a non-empty string",
        filePath,
      });
    }
  }

  const rawReasoning = stageDef["x-turbo-reasoningLevel"];
  if (rawReasoning !== undefined && rawReasoning !== null) {
    if (typeof rawReasoning === "string" && rawReasoning.trim().length > 0) {
      reasoningLevel = rawReasoning.trim();
    } else {
      diagnostics.push({
        code: "STAGE_INVALID_ROLE_OVERRIDE",
        severity: "error",
        message: "x-turbo-reasoningLevel must be a non-empty string",
        filePath,
      });
    }
  }

  if (model === undefined && reasoningLevel === undefined) {
    return undefined;
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
  };
}

function applyGateOverrides(params: {
  readonly stageName: string;
  readonly rawGates: Readonly<Record<string, RawGate>> | undefined;
  readonly overrides: Readonly<Record<string, RawGateOverride | null>> | undefined;
  readonly filePath: string;
  readonly diagnostics: Diagnostic[];
}): readonly CompiledGate[] {
  const gatesMap = new Map<string, { when?: string; prompt: string; outputs: string }>();
  if (params.rawGates) {
    for (const [name, g] of Object.entries(params.rawGates)) {
      gatesMap.set(name, {
        ...(g.when !== undefined ? { when: g.when } : {}),
        prompt: g.prompt,
        outputs: g.outputs,
      });
    }
  }

  if (params.overrides) {
    for (const [gateName, patch] of Object.entries(params.overrides)) {
      const existing = gatesMap.get(gateName);
      if (patch === null) {
        if (!existing) {
          params.diagnostics.push({
            code: "BLUEPRINT_UNKNOWN_GATE_OVERRIDE",
            severity: "error",
            message: `gateOverrides.${params.stageName}.${gateName} is null, but stage "${params.stageName}" has no gate "${gateName}"`,
            filePath: params.filePath,
          });
        } else {
          gatesMap.delete(gateName);
        }
        continue;
      }

      if (existing) {
        let nextWhen = existing.when;
        if (patch.when !== undefined) {
          nextWhen = patch.when.trim().length === 0 ? undefined : patch.when;
        }
        gatesMap.set(gateName, {
          ...(nextWhen !== undefined ? { when: nextWhen } : {}),
          prompt: patch.prompt ?? existing.prompt,
          outputs: patch.outputs ?? existing.outputs,
        });
      } else {
        if (!patch.prompt || !patch.outputs) {
          params.diagnostics.push({
            code: "BLUEPRINT_INVALID_GATE_OVERRIDE",
            severity: "error",
            message: `Adding new gate "${gateName}" on stage "${params.stageName}" via gateOverrides requires both "prompt" and "outputs"`,
            filePath: params.filePath,
          });
          continue;
        }
        const nextWhen =
          patch.when !== undefined && patch.when.trim().length > 0
            ? patch.when
            : undefined;
        gatesMap.set(gateName, {
          ...(nextWhen !== undefined ? { when: nextWhen } : {}),
          prompt: patch.prompt,
          outputs: patch.outputs,
        });
      }
    }
  }

  const out: CompiledGate[] = [];
  for (const [name, g] of gatesMap.entries()) {
    out.push({
      name,
      ...(g.when !== undefined ? { when: g.when } : {}),
      prompt: g.prompt,
      outputs: g.outputs,
    });
  }
  return out;
}

export function compileBlueprint(
  params: CompileBlueprintParams,
): CompileBlueprintResult {
  const globalStageNames = new Set<string>();
  const containmentEdges = new Map<string, Set<string>>();

  const addContainmentEdge = (parentWorker: string, childScopeWorker: string): void => {
    const existing = containmentEdges.get(parentWorker) ?? new Set<string>();
    existing.add(childScopeWorker);
    containmentEdges.set(parentWorker, existing);
  };

  const resolveEffectiveWorker = (
    authoredWorker: string,
    stageOrForemanKey: string,
    overlay: BlueprintOverlayContext | undefined,
    diagnosticFilePath: string,
  ): string | undefined => {
    let candidate = authoredWorker;
    if (overlay) {
      const staffed = overlay.staffing[stageOrForemanKey];
      if (staffed !== undefined) {
        candidate = staffed;
      }
      const unversioned = stripWarpVersion(candidate);
      if (
        /^warp\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*@/.test(candidate) &&
        !overlay.warpVersionsByUnversioned.has(unversioned)
      ) {
        const atIdx = candidate.lastIndexOf("@");
        if (atIdx !== -1) {
          overlay.warpVersionsByUnversioned.set(
            unversioned,
            candidate.slice(atIdx + 1),
          );
        }
      }
      const replacement =
        overlay.workers[unversioned] ?? overlay.workers[candidate];
      if (replacement !== undefined) {
        candidate = replacement;
      }
    }
    return params.resolveWorkerRef(candidate, diagnosticFilePath, params.diagnostics);
  };

  const expandImportedBlueprint = (
    rawExtends: RawSharedRef,
    ownOverlay: BlueprintOverlayInput,
    parentOverlay: BlueprintOverlayContext | undefined,
    extendsStack: ReadonlySet<string>,
    isNested: boolean,
    scopeStaffingKey: string,
    enclosingWorker: string | undefined,
    diagnosticFilePath: string,
  ): CompiledBlueprintScope | undefined => {
    const refKey = refKeyForExtends(rawExtends);
    if (extendsStack.has(refKey)) {
      params.diagnostics.push({
        code: "BLUEPRINT_EXTENDS_CYCLE",
        severity: "error",
        message: `Cyclic blueprint extends reference detected: "${refKey}"`,
        filePath: diagnosticFilePath,
      });
      return undefined;
    }

    const resolved = params.resolver.resolveBlueprint(
      rawExtends,
      diagnosticFilePath,
      params.diagnostics,
    );
    if (!resolved) {
      return undefined;
    }

    const nextStack = new Set(extendsStack);
    nextStack.add(refKey);

    if (resolved.resource.blueprint.extends) {
      const mergedChainOverlay = mergeBlueprintOverlays(
        {
          params: resolved.resource.blueprint.params,
          staffing: resolved.resource.blueprint.staffing,
          workers: resolved.resource.blueprint.workers,
          gateOverrides: resolved.resource.blueprint.gateOverrides,
        },
        ownOverlay,
      );
      return expandImportedBlueprint(
        resolved.resource.blueprint.extends,
        mergedChainOverlay,
        parentOverlay,
        nextStack,
        isNested,
        scopeStaffingKey,
        enclosingWorker,
        resolved.resource.filePath,
      );
    }

    const warpRefs = new Map<string, string>();
    collectWarpRefsInBlueprint(resolved.resource.blueprint, warpRefs);

    const normalizedOwnOverlay: BlueprintOverlayInput = {
      ...(ownOverlay.params !== undefined ? { params: ownOverlay.params } : {}),
      ...(ownOverlay.staffing !== undefined
        ? {
            staffing: normalizeNestedStaffing(
              ownOverlay.staffing,
              scopeStaffingKey,
              isNested,
            ),
          }
        : {}),
      ...(ownOverlay.workers !== undefined ? { workers: ownOverlay.workers } : {}),
      ...(ownOverlay.gateOverrides !== undefined
        ? { gateOverrides: ownOverlay.gateOverrides }
        : {}),
    };

    const effectiveOverlayConfig = parentOverlay
      ? mergeBlueprintOverlays(normalizedOwnOverlay, {
          params: parentOverlay.params,
          staffing: stripForemanStaffing(parentOverlay.staffing),
          workers: parentOverlay.workers,
          gateOverrides: parentOverlay.gateOverrides,
        })
      : normalizedOwnOverlay;

    if (effectiveOverlayConfig.workers) {
      for (const [sharedKey, replacementName] of Object.entries(
        effectiveOverlayConfig.workers,
      )) {
        const resolvedReplacement = params.resolveWorkerRef(
          replacementName,
          diagnosticFilePath,
          params.diagnostics,
        );
        if (resolvedReplacement) {
          const workerExtends = params.getWorkerExtendsRef(resolvedReplacement);
          const originalWarpRef = warpRefs.get(sharedKey);
          if (
            workerExtends &&
            originalWarpRef &&
            workerExtends.startsWith(`${sharedKey}@`)
          ) {
            const resolvedOriginal = params.resolver.resolveWorker(
              originalWarpRef,
              diagnosticFilePath,
              [],
            );
            const selectedWarpVer = resolvedOriginal?.resource.version;
            const constraint = workerExtends.slice(`${sharedKey}@`.length);
            if (selectedWarpVer && !satisfiesSemver(selectedWarpVer, constraint)) {
              params.diagnostics.push({
                code: "BLUEPRINT_WORKER_VERSION_MISMATCH",
                severity: "error",
                message: `Replacement worker "${replacementName}" extends "${workerExtends}", which does not admit selected version "${selectedWarpVer}"`,
                filePath: diagnosticFilePath,
              });
            }
          }
        }
      }
    }

    const overlay: BlueprintOverlayContext = {
      params: effectiveOverlayConfig.params ?? {},
      staffing: effectiveOverlayConfig.staffing ?? {},
      workers: effectiveOverlayConfig.workers ?? {},
      gateOverrides: effectiveOverlayConfig.gateOverrides ?? {},
      promptBaseDir: resolved.resource.baseDir,
      fallbackBaseDir: resolved.sourceDir,
      seenStagesInImport: new Set<string>(),
      seenLeafStagesInImport: new Set<string>(),
      warpVersionsByUnversioned: warpRefs,
    };

    const compiled = compileScope({
      scopeDef: resolved.resource.blueprint,
      scopeStaffingKey,
      overlay,
      extendsStack: nextStack,
      isNested,
      enclosingWorker,
      diagnosticFilePath: resolved.resource.filePath,
    });

    if (parentOverlay) {
      for (const stageName of overlay.seenStagesInImport) {
        parentOverlay.seenStagesInImport.add(stageName);
      }
      for (const leafName of overlay.seenLeafStagesInImport) {
        parentOverlay.seenLeafStagesInImport.add(leafName);
      }
    }

    for (const paramStage of Object.keys(ownOverlay.params ?? {})) {
      if (!overlay.seenStagesInImport.has(paramStage)) {
        params.diagnostics.push({
          code: "BLUEPRINT_UNKNOWN_OVERLAY_STAGE",
          severity: "error",
          message: `params.${paramStage} targets unknown stage "${paramStage}"`,
          filePath: diagnosticFilePath,
        });
      } else if (!overlay.seenLeafStagesInImport.has(paramStage)) {
        params.diagnostics.push({
          code: "BLUEPRINT_PARAMS_ON_SCOPE",
          severity: "error",
          message: `params.${paramStage} cannot target a nested scope stage; only leaf stages accept prompt parameters`,
          filePath: diagnosticFilePath,
        });
      }
    }

    for (const staffKey of Object.keys(ownOverlay.staffing ?? {})) {
      if (staffKey !== "foreman" && !overlay.seenStagesInImport.has(staffKey)) {
        params.diagnostics.push({
          code: "BLUEPRINT_UNKNOWN_OVERLAY_STAGE",
          severity: "error",
          message: `staffing.${staffKey} targets unknown stage "${staffKey}"`,
          filePath: diagnosticFilePath,
        });
      }
    }

    for (const gateStage of Object.keys(ownOverlay.gateOverrides ?? {})) {
      if (!overlay.seenStagesInImport.has(gateStage)) {
        params.diagnostics.push({
          code: "BLUEPRINT_UNKNOWN_OVERLAY_STAGE",
          severity: "error",
          message: `gateOverrides.${gateStage} targets unknown stage "${gateStage}"`,
          filePath: diagnosticFilePath,
        });
      }
    }

    return compiled;
  };

  const compileScope = (scopeInput: {
    readonly scopeDef: {
      readonly worker?: string;
      readonly start?: { readonly to: RawEdgeSpec };
      readonly stages?: Readonly<Record<string, RawBlueprintStage>>;
    };
    readonly scopeStaffingKey: string;
    readonly overlay?: BlueprintOverlayContext;
    readonly extendsStack: ReadonlySet<string>;
    readonly isNested: boolean;
    readonly enclosingWorker?: string;
    readonly diagnosticFilePath: string;
  }): CompiledBlueprintScope | undefined => {
    const rawWorker = scopeInput.scopeDef.worker;
    const rawStart = scopeInput.scopeDef.start;
    const rawStages = scopeInput.scopeDef.stages;

    if (!rawWorker || !rawStart || !rawStages) {
      params.diagnostics.push({
        code: "BLUEPRINT_INVALID_SCOPE",
        severity: "error",
        message: "Blueprint scope must declare worker, start, and stages",
        filePath: scopeInput.diagnosticFilePath,
      });
      return undefined;
    }

    const scopeWorker = resolveEffectiveWorker(
      rawWorker,
      scopeInput.scopeStaffingKey,
      scopeInput.overlay,
      scopeInput.diagnosticFilePath,
    );
    const effectiveScopeWorker = scopeWorker ?? rawWorker;

    if (!scopeInput.isNested) {
      if (scopeWorker && params.foremanWorker && scopeWorker !== params.foremanWorker) {
        params.diagnostics.push({
          code: "BLUEPRINT_ROOT_NOT_FOREMAN",
          severity: "error",
          message: `Root blueprint worker "${effectiveScopeWorker}" must resolve to the Factory foreman "${params.foremanWorker}"`,
          filePath: scopeInput.diagnosticFilePath,
        });
      }
    } else {
      if (scopeWorker && scopeWorker === params.foremanWorker) {
        params.diagnostics.push({
          code: "BLUEPRINT_NESTED_FOREMAN",
          severity: "error",
          message: `Foreman worker "${params.foremanWorker}" cannot be staffed inside a nested scope`,
          filePath: scopeInput.diagnosticFilePath,
        });
      }
      if (scopeInput.enclosingWorker) {
        addContainmentEdge(scopeInput.enclosingWorker, effectiveScopeWorker);
      }
    }

    const startEdges = normalizeEdges(rawStart.to);
    const stagesRecord: Record<string, CompiledStage> = {};
    const stageOrder: string[] = [];

    for (const [stageName, stageDef] of Object.entries(rawStages)) {
      if (
        stageName.length === 0 ||
        stageName.includes("/") ||
        stageName === "start" ||
        stageName === "end" ||
        stageName === "foreman"
      ) {
        params.diagnostics.push({
          code: "BLUEPRINT_INVALID_STAGE_NAME",
          severity: "error",
          message: `Invalid stage name "${stageName}"`,
          filePath: scopeInput.diagnosticFilePath,
        });
      }

      if (globalStageNames.has(stageName)) {
        params.diagnostics.push({
          code: "BLUEPRINT_DUPLICATE_STAGE_NAME",
          severity: "error",
          message: `Stage name "${stageName}" is duplicated in the blueprint (stage names must be globally unique)`,
          filePath: scopeInput.diagnosticFilePath,
        });
      } else {
        globalStageNames.add(stageName);
      }

      if (scopeInput.overlay) {
        scopeInput.overlay.seenStagesInImport.add(stageName);
      }

      stageOrder.push(stageName);
      const outEdges = normalizeEdges(stageDef.to);

      const outputFields =
        stageDef.outputs !== undefined
          ? parseOutputFields(stageDef.outputs)
          : undefined;
      const roleOverride = extractStageRoleOverride(
        stageDef,
        scopeInput.diagnosticFilePath,
        params.diagnostics,
        params.checkRouterRef,
      );
      const mergeGate = parseMergeGatePolicy(
        stageDef["x-turbo-mergeGate"],
        scopeInput.diagnosticFilePath,
        params.diagnostics,
      );

      if (stageDef.extends !== undefined) {
        const importedScope = expandImportedBlueprint(
          stageDef.extends,
          {
            params: stageDef.params,
            staffing: stageDef.staffing,
            workers: stageDef.workers,
            gateOverrides: stageDef.gateOverrides,
          },
          scopeInput.overlay,
          scopeInput.extendsStack,
          true,
          stageName,
          effectiveScopeWorker,
          scopeInput.diagnosticFilePath,
        );
        if (!importedScope) {
          continue;
        }
        const gates = applyGateOverrides({
          stageName,
          rawGates: stageDef.gates,
          overrides: scopeInput.overlay?.gateOverrides[stageName],
          filePath: scopeInput.diagnosticFilePath,
          diagnostics: params.diagnostics,
        });
        stagesRecord[stageName] = {
          kind: "scope",
          name: stageName,
          ...(stageDef.displayName ? { displayName: stageDef.displayName } : {}),
          ...(stageDef.description ? { description: stageDef.description } : {}),
          worker: importedScope.worker,
          ...(stageDef.inputs !== undefined ? { inputs: stageDef.inputs } : {}),
          ...(stageDef.outputs !== undefined ? { outputs: stageDef.outputs } : {}),
          ...(outputFields !== undefined && outputFields.length > 0
            ? { outputFields }
            : {}),
          ...(roleOverride !== undefined ? { roleOverride } : {}),
          ...(mergeGate !== undefined ? { mergeGate } : {}),
          scope: importedScope,
          gates,
          to: outEdges,
        };
        continue;
      }

      if (stageDef.start !== undefined && stageDef.stages !== undefined) {
        const nestedScope = compileScope({
          scopeDef: {
            worker: stageDef.worker,
            start: stageDef.start,
            stages: stageDef.stages,
          },
          scopeStaffingKey: stageName,
          overlay: scopeInput.overlay,
          extendsStack: scopeInput.extendsStack,
          isNested: true,
          enclosingWorker: effectiveScopeWorker,
          diagnosticFilePath: scopeInput.diagnosticFilePath,
        });
        if (!nestedScope) {
          continue;
        }
        const gates = applyGateOverrides({
          stageName,
          rawGates: stageDef.gates,
          overrides: scopeInput.overlay?.gateOverrides[stageName],
          filePath: scopeInput.diagnosticFilePath,
          diagnostics: params.diagnostics,
        });
        stagesRecord[stageName] = {
          kind: "scope",
          name: stageName,
          ...(stageDef.displayName ? { displayName: stageDef.displayName } : {}),
          ...(stageDef.description ? { description: stageDef.description } : {}),
          worker: nestedScope.worker,
          ...(stageDef.inputs !== undefined ? { inputs: stageDef.inputs } : {}),
          ...(stageDef.outputs !== undefined ? { outputs: stageDef.outputs } : {}),
          ...(outputFields !== undefined && outputFields.length > 0
            ? { outputFields }
            : {}),
          ...(roleOverride !== undefined ? { roleOverride } : {}),
          ...(mergeGate !== undefined ? { mergeGate } : {}),
          scope: nestedScope,
          gates,
          to: outEdges,
        };
        continue;
      }

      if (scopeInput.overlay) {
        scopeInput.overlay.seenLeafStagesInImport.add(stageName);
      }

      const stageWorkerRaw = stageDef.worker ?? "";
      const stageWorker =
        resolveEffectiveWorker(
          stageWorkerRaw,
          stageName,
          scopeInput.overlay,
          scopeInput.diagnosticFilePath,
        ) ?? stageWorkerRaw;

      if (scopeInput.isNested && stageWorker === params.foremanWorker) {
        params.diagnostics.push({
          code: "BLUEPRINT_NESTED_FOREMAN",
          severity: "error",
          message: `Foreman worker "${params.foremanWorker}" cannot be staffed inside nested stage "${stageName}"`,
          filePath: scopeInput.diagnosticFilePath,
        });
      }

      let rawPromptText = "";
      let promptFile: string | undefined;
      let promptDiagPath = scopeInput.diagnosticFilePath;

      if (typeof stageDef.prompt === "string") {
        rawPromptText = stageDef.prompt.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      } else if (stageDef.prompt && typeof stageDef.prompt.file === "string") {
        promptFile = stageDef.prompt.file;
        promptDiagPath = promptFile;
        const baseDir = scopeInput.overlay?.promptBaseDir ?? params.factoryRoot;
        let readRes = readSafeRelativeFile(baseDir, promptFile, promptDiagPath);
        if (!readRes.ok && scopeInput.overlay?.fallbackBaseDir) {
          readRes = readSafeRelativeFile(
            scopeInput.overlay.fallbackBaseDir,
            promptFile,
            promptDiagPath,
          );
        }
        if (!readRes.ok || readRes.content === undefined) {
          params.diagnostics.push(...readRes.diagnostics);
        } else {
          const parsedPrompt = parseStagePromptContent(
            readRes.content,
            promptDiagPath,
          );
          if (!parsedPrompt.ok || parsedPrompt.body === undefined) {
            params.diagnostics.push(...parsedPrompt.diagnostics);
          } else {
            rawPromptText = parsedPrompt.body;
          }
        }
      }

      const stageParamValues = scopeInput.overlay?.params[stageName];
      const expandedPrompt = expandPromptTemplate({
        prompt: rawPromptText,
        values: stageParamValues,
        filePath: promptDiagPath,
        resourceKind: "stage",
        resourceId: stageName,
      });
      params.diagnostics.push(...expandedPrompt.diagnostics);

      if (expandedPrompt.text.trim().length === 0) {
        params.diagnostics.push({
          code: "BLUEPRINT_EMPTY_STAGE_PROMPT",
          severity: "error",
          message: `Stage "${stageName}" resolved to an empty prompt`,
          filePath: promptDiagPath,
        });
      }

      const gates = applyGateOverrides({
        stageName,
        rawGates: stageDef.gates,
        overrides: scopeInput.overlay?.gateOverrides[stageName],
        filePath: scopeInput.diagnosticFilePath,
        diagnostics: params.diagnostics,
      });

      stagesRecord[stageName] = {
        kind: "leaf",
        name: stageName,
        ...(stageDef.displayName ? { displayName: stageDef.displayName } : {}),
        ...(stageDef.description ? { description: stageDef.description } : {}),
        worker: stageWorker,
        ...(stageDef.inputs !== undefined ? { inputs: stageDef.inputs } : {}),
        ...(stageDef.outputs !== undefined ? { outputs: stageDef.outputs } : {}),
        ...(outputFields !== undefined && outputFields.length > 0
          ? { outputFields }
          : {}),
        ...(roleOverride !== undefined ? { roleOverride } : {}),
        ...(mergeGate !== undefined ? { mergeGate } : {}),
        prompt: expandedPrompt.text,
        ...(promptFile !== undefined ? { promptFile } : {}),
        gates,
        to: outEdges,
      };
    }

    const siblingNames = new Set(Object.keys(stagesRecord));
    for (const edge of startEdges) {
      if (edge.stage === "end" || !siblingNames.has(edge.stage)) {
        params.diagnostics.push({
          code: "BLUEPRINT_INVALID_START_TARGET",
          severity: "error",
          message: `start.to targets "${edge.stage}", which is not a sibling stage in this scope`,
          filePath: scopeInput.diagnosticFilePath,
        });
      }
    }

    for (const [stageName, stage] of Object.entries(stagesRecord)) {
      for (const edge of stage.to) {
        if (edge.stage !== "end" && !siblingNames.has(edge.stage)) {
          params.diagnostics.push({
            code: "BLUEPRINT_INVALID_EDGE_TARGET",
            severity: "error",
            message: `Stage "${stageName}" edge targets "${edge.stage}", which is neither a sibling stage in this scope nor "end"`,
            filePath: scopeInput.diagnosticFilePath,
          });
        }
      }
    }

    if (!isEndReachableFromStart(startEdges, stagesRecord)) {
      params.diagnostics.push({
        code: "BLUEPRINT_END_UNREACHABLE",
        severity: "error",
        message: 'Target "end" is not reachable from "start" in blueprint scope',
        filePath: scopeInput.diagnosticFilePath,
      });
    }

    return {
      worker: effectiveScopeWorker,
      start: startEdges,
      stages: stagesRecord,
      stageOrder,
    };
  };

  let rootScope: CompiledBlueprintScope | undefined;
  if (params.rawBlueprint.extends !== undefined) {
    rootScope = expandImportedBlueprint(
      params.rawBlueprint.extends,
      {
        params: params.rawBlueprint.params,
        staffing: params.rawBlueprint.staffing,
        workers: params.rawBlueprint.workers,
        gateOverrides: params.rawBlueprint.gateOverrides,
      },
      undefined,
      new Set<string>(),
      false,
      "foreman",
      undefined,
      "factory.yaml",
    );
  } else {
    rootScope = compileScope({
      scopeDef: params.rawBlueprint,
      scopeStaffingKey: "foreman",
      extendsStack: new Set<string>(),
      isNested: false,
      diagnosticFilePath: "factory.yaml",
    });
  }

  detectContainmentCycles(containmentEdges, params.diagnostics);

  return {
    blueprint: rootScope,
    stageNames: globalStageNames,
  };
}

function collectWarpRefsInBlueprint(
  bp: RawBlueprint,
  out: Map<string, string>,
): void {
  const inspectWorker = (w: string | undefined): void => {
    if (!w) {
      return;
    }
    const m = /^(warp\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*)@([^@\s][^@\r\n]*)$/.exec(
      w,
    );
    if (m && m[1]) {
      out.set(m[1], w);
    }
  };

  inspectWorker(bp.worker);
  if (bp.stages) {
    for (const stage of Object.values(bp.stages)) {
      inspectWorker(stage.worker);
      if (stage.stages) {
        collectWarpRefsInBlueprint(
          { worker: stage.worker, stages: stage.stages },
          out,
        );
      }
    }
  }
}

function isEndReachableFromStart(
  startEdges: readonly CompiledEdge[],
  stages: Readonly<Record<string, CompiledStage>>,
): boolean {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const edge of startEdges) {
    if (stages[edge.stage] && !visited.has(edge.stage)) {
      visited.add(edge.stage);
      queue.push(edge.stage);
    }
  }

  while (queue.length > 0) {
    const currentName = queue.shift();
    if (!currentName) {
      continue;
    }
    const currentStage = stages[currentName];
    if (!currentStage) {
      continue;
    }
    for (const edge of currentStage.to) {
      if (edge.stage === "end") {
        return true;
      }
      if (stages[edge.stage] && !visited.has(edge.stage)) {
        visited.add(edge.stage);
        queue.push(edge.stage);
      }
    }
  }

  return false;
}

function detectContainmentCycles(
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  diagnostics: Diagnostic[],
): void {
  const state = new Map<string, 1 | 2>();

  const dfs = (node: string, path: readonly string[]): boolean => {
    state.set(node, 1);
    const neighbors = edges.get(node);
    if (neighbors) {
      for (const next of neighbors) {
        const nextState = state.get(next);
        if (nextState === 1) {
          const cyclePath = [...path, next].join(" -> ");
          diagnostics.push({
            code: "BLUEPRINT_WORKER_CONTAINMENT_CYCLE",
            severity: "error",
            message: `Cyclic worker containment across nested blueprint scopes: ${cyclePath}`,
            filePath: "factory.yaml",
          });
          return true;
        }
        if (nextState === undefined) {
          if (dfs(next, [...path, next])) {
            return true;
          }
        }
      }
    }
    state.set(node, 2);
    return false;
  };

  for (const node of edges.keys()) {
    if (state.get(node) === undefined) {
      dfs(node, [node]);
    }
  }
}
