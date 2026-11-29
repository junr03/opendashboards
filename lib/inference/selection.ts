import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "@/config";
import { inferenceModels, type InferenceModel } from "@/config/inference-models";

const selection = new AsyncLocalStorage<InferenceModel>();
export function configuredModels() { return inferenceModels(config().inference); }
export function resolveInferenceModel(id = "default") { return configuredModels().find(model => model.id === id); }
export function currentInferenceModel(): InferenceModel { return selection.getStore() ?? configuredModels()[0]; }
/** Keep nested dashboard generation on the turn's choice, isolated from concurrent users/turns. */
export function withInferenceModel<T>(model: InferenceModel, run: () => T): T { return selection.run(model, run); }
