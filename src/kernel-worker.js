import { parentPort } from 'node:worker_threads';
import { renderResizedFast, cropTensorFast, normalizeTensorFast } from './kernel.js';

/**
 * Worker-thread batch kernel. Each job renders one request's cacheable
 * content tensor (resize -> crop -> normalize) with the same deterministic
 * math as the inline kernel; the Float32 buffer is transferred back to the
 * coordinator so pixel data is never copied.
 */
parentPort.on('message', async (message) => {
  if (!message || message.kind !== 'preprocess') return;
  const { jobId, meta, plan, normalize } = message;
  try {
    let content = await renderResizedFast(meta, plan, { yieldEveryRows: 0 });
    if (plan.crop) content = cropTensorFast(content, plan.crop);
    if (normalize) content = normalizeTensorFast(content, normalize);
    parentPort.postMessage(
      {
        kind: 'result',
        jobId,
        ok: true,
        shape: content.shape,
        dtype: content.dtype,
        buffer: content.data.buffer,
      },
      [content.data.buffer],
    );
  } catch (error) {
    parentPort.postMessage({
      kind: 'result',
      jobId,
      ok: false,
      error: {
        name: error?.name ?? 'Error',
        code: error?.code ?? null,
        message: error?.message ?? String(error),
      },
    });
  }
});
