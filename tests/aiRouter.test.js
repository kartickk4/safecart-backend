const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const geminiService = require('../src/services/geminiService');
const aiRouterService = require('../src/services/aiRouterService');

describe('AI Router & Gemini Specialty Routing', () => {
  it('exports generateWithFallback from geminiService so routeTextCompletion fallback works', () => {
    assert.equal(typeof geminiService.generateWithFallback, 'function');
  });

  it('routes fast tasks to lightweight Groq models first and reasoning tasks to 120b first', () => {
    const fastModels = aiRouterService.getGroqModelsForTask('fast');
    const reasoningModels = aiRouterService.getGroqModelsForTask('reasoning');

    assert.equal(fastModels[0], 'llama-3.1-8b-instant');
    assert.equal(reasoningModels[0], 'openai/gpt-oss-120b');
    assert.ok(fastModels.length >= 3);
    assert.ok(reasoningModels.length >= 4);
  });

  it('reports vision support accurately based on GEMINI_API_KEY', () => {
    const prev = process.env.GEMINI_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      assert.equal(aiRouterService.hasVisionSupport(), false);
      process.env.GEMINI_API_KEY = 'test-key';
      assert.equal(aiRouterService.hasVisionSupport(), true);
    } finally {
      if (prev === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prev;
    }
  });
});
