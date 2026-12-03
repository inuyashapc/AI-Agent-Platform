// Mỗi tool = định nghĩa gửi cho Claude (def) + hàm JS chạy thật trên server (run).
const schema = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export const TOOLS = {
  calculator: {
    def: {
      name: 'calculator',
      description: 'Tính một biểu thức số học, ví dụ "(2+3)*4/5". Hỗ trợ + - * / % ** và dấu ngoặc.',
      strict: true,
      input_schema: schema({ expression: { type: 'string', description: 'Biểu thức cần tính' } }),
    },
    run: ({ expression }) => {
      if (typeof expression !== 'string' || !/^[\d\s+\-*/%.()]+$/.test(expression)) {
        throw new Error('Biểu thức chỉ được chứa số, khoảng trắng và + - * / % ( )');
      }
      // ponytail: Function() an toàn ở đây vì regex trên chặn mọi tên biến/hàm
      const value = Function(`"use strict"; return (${expression});`)();
      if (!Number.isFinite(value)) throw new Error('Kết quả không phải số hữu hạn');
      return String(value);
    },
  },

  get_time: {
    def: {
      name: 'get_time',
      description: 'Lấy ngày giờ hiện tại theo một múi giờ IANA.',
      strict: true,
      input_schema: schema({
        timezone: { type: 'string', description: 'Múi giờ IANA, ví dụ "Asia/Ho_Chi_Minh"' },
      }),
    },
    run: ({ timezone }) =>
      new Date().toLocaleString('vi-VN', { timeZone: timezone, dateStyle: 'full', timeStyle: 'long' }),
  },

  fetch_url: {
    def: {
      name: 'fetch_url',
      description: 'Tải một trang web (http/https) và trả về phần chữ của trang.',
      strict: true,
      input_schema: schema({ url: { type: 'string', description: 'URL đầy đủ' } }),
    },
    run: async ({ url }) => {
      const u = new URL(url);
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Chỉ hỗ trợ http/https');
      // ponytail: không chặn IP nội bộ (SSRF), ổn khi chạy local; deploy thì thêm allowlist domain
      const res = await fetch(u, { signal: AbortSignal.timeout(10_000) });
      const text = (await res.text())
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const LIMIT = 20_000;
      const body = text.length > LIMIT
        ? `${text.slice(0, LIMIT)}\n[Đã cắt bớt: trang có ${text.length} ký tự, chỉ trả ${LIMIT}]`
        : text;
      return `HTTP ${res.status}\n${body}`;
    },
  },
};

// Chạy tool Claude yêu cầu; lỗi trả về dạng is_error để Claude tự xử lý tiếp.
export async function runTool(name, input, allowed = Object.keys(TOOLS)) {
  try {
    if (!allowed.includes(name) || !TOOLS[name]) throw new Error(`Tool "${name}" không được bật cho agent này`);
    return { content: String(await TOOLS[name].run(input)) };
  } catch (e) {
    return { content: `Lỗi: ${e.message}`, is_error: true };
  }
}
