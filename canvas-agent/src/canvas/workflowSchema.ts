import { z } from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max);
const identifier = text(160);
const project = { projectId: identifier };
const revision = { ...project, baseRevision: identifier };

export const importImagesSchema = z.array(z.strictObject({
  clientId: text(80),
  source: text(10_000_000).refine(
    value => /^(?:https?:\/\/|file:\/\/|\/|[a-z]:[\\/]|\\\\)/i.test(value)
      || /^data:image\/(?:png|jpe?g|webp|gif|bmp|tiff|avif);base64,/i.test(value),
    'source must be an absolute local path, file URL, HTTP(S) URL, or raster image data URL'
  ),
  fileName: text(260).optional(),
  displayName: text(200).optional(),
})).min(1).max(12);

const generation = {
  prompt: text(16_000),
  model: identifier.optional(),
  aspectRatio: text(32).optional(),
  resolution: text(32).optional(),
  references: z.array(identifier).max(48).optional().describe(
    'Ordered existing image node IDs or imported clientIds. For video, $image is this shot’s generated image. Omit to use that image if present, or pass [] for text only.'
  ),
};

const shot = z.strictObject({
  id: text(80),
  label: text(80).optional(),
  image: z.strictObject({
    ...generation,
    outputCount: z.literal([1, 2, 4]).optional(),
  }).optional(),
  video: z.strictObject({
    ...generation,
    duration: z.number().int().nonnegative().optional().describe('Duration in seconds'),
    inputMode: z.enum(['automatic', 'first-last']).optional(),
  }).optional(),
}).refine(value => value.image || value.video, 'Each shot requires an image or video stage.');

export const workflowToolSchemas = {
  canvas_list_models: z.strictObject(project),
  canvas_build_workflow: z.strictObject({
    ...revision,
    images: importImagesSchema.optional(),
    shots: z.array(shot).min(1).max(24),
  }).refine(({ shots }) => new Set(shots.map(item => item.id)).size === shots.length, 'Duplicate shot ID')
    .refine(({ images }) => !images || new Set(images.map(item => item.clientId)).size === images.length, 'Duplicate image clientId'),
  canvas_run_workflow: z.strictObject({
    ...revision,
    requestId: identifier,
    nodeIds: z.array(identifier).min(1).max(48).refine(ids => new Set(ids).size === ids.length, 'Duplicate node ID'),
  }),
  canvas_workflow_status: z.strictObject({ ...project, requestId: identifier }),
  canvas_select_workflow_image: z.strictObject({
    ...revision,
    videoNodeId: identifier,
    imageNodeId: identifier,
  }),
};

export const workflowActionSchema = z.discriminatedUnion('type', [
  workflowToolSchemas.canvas_list_models.extend({ type: z.literal('list_models') }),
  workflowToolSchemas.canvas_build_workflow.safeExtend({ type: z.literal('build_workflow') }),
  workflowToolSchemas.canvas_run_workflow.extend({ type: z.literal('run_workflow') }),
  workflowToolSchemas.canvas_workflow_status.extend({ type: z.literal('workflow_status') }),
  workflowToolSchemas.canvas_select_workflow_image.extend({ type: z.literal('select_workflow_image') }),
]);

export type WorkflowAction = z.infer<typeof workflowActionSchema>;
