import { describe, expect, it } from 'vitest';
import { contentTypeFor } from './s3.js';

describe('contentTypeFor', () => {
  it('slides 的 .pptx 用标准 presentationml MIME', () => {
    expect(contentTypeFor('季度复盘.pptx')).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    expect(contentTypeFor('季度复盘.pdf')).toBe('application/pdf');
  });
});
