import axios, { AxiosRequestConfig } from 'axios';
import { Slide, Attachment } from "../types";

// Ollama 配置（可抽离到环境变量）
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://10.106.130.222:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen3:4b'; // 替换为你部署的模型名（如gemma2、mistral等）

// 幻灯片生成的系统指令（增强格式约束）
const OUTLINE_SYSTEM_INSTRUCTION = `
你是一位世界级的演示文稿设计师，你的目标是根据用户输入创建 JSON 格式的幻灯片数组。
严格遵循以下规则：
1. 输出必须是**纯 JSON 字符串**，不包含任何额外的解释、Markdown 格式或代码块。
2. 每个幻灯片必须包含 "title"（字符串）、"content"（字符串）、"visualDescription"（字符串）三个字段。
3. content 字段规则：
   - 使用换行符（\\n）分隔要点，**不使用 Markdown 符号（如-/*）**，仅保留文本和换行。
   - 内容简洁、有冲击力、易读。
4. visualDescription 字段规则：
   - 为图像生成器提供详细的提示词（包含风格、颜色、光线、主题）。
   - 图像中**不包含任何文字**。
5. 幻灯片数量最多 12 张，除非用户特别要求。
`;

// 单张幻灯片的系统指令
const SINGLE_SLIDE_SYSTEM_INSTRUCTION = `
你是一位世界级的演示文稿设计师，你的目标是根据现有演示文稿的上下文创建单张幻灯片的 JSON 对象。
严格遵循以下规则：
1. 输出必须是**纯 JSON 字符串**，不包含任何额外的解释、Markdown 格式或代码块。
2. 幻灯片必须包含 "title"（字符串）、"content"（字符串）、"visualDescription"（字符串）三个字段。
3. content 字段使用换行符（\\n）分隔要点，不使用 Markdown 符号。
4. 新幻灯片需与现有演示文稿的风格、语气一致，逻辑上承接前文并引出后文。
5. visualDescription 字段为图像生成器提供详细的提示词（包含风格、颜色、光线、主题）。
`;

// 图片生成的提示词
const IMAGE_PROMPT_TEMPLATE = `
根据以下信息生成适用于演示文稿的背景图片描述（用于 AI 图像生成器）：
1. 视觉概念：{visualDescription}
2. 幻灯片标题：{title}
3. 风格要求：
   - 专业、电影感、极简主义、深色模式美学。
   - 16:9 宽高比，中心区域简洁以适配文本叠加。
   - 图片中**不包含任何文字、字符**，仅作为背景。
   
请输出**详细的图像生成提示词**（纯文本，无需 JSON），重点描述风格、颜色、构图和主题。
`;

/**
 * 通用 Ollama 调用函数（流式）
 * @param prompt 提示词
 * @param systemInstruction 系统指令
 * @param onChunk 流式回调
 * @returns 完整响应文本
 */
const callOllamaStream = async (
  prompt: string,
  systemInstruction: string,
  onChunk: (text: string) => void
): Promise<string> => {
  try {
    const response = await axios.post(
      `${OLLAMA_BASE_URL}/api/generate`,
      {
        model: OLLAMA_MODEL,
        prompt,
        system: systemInstruction,
        stream: true,
        format: "json", // 要求模型输出 JSON 格式（部分模型支持）
        options: {
          temperature: 0.7, // 创造性参数，可调整
          num_ctx: 4096, // 上下文窗口大小
        },
      },
      {
        responseType: 'stream',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    let fullText = '';
    const stream = response.data;

    for await (const chunk of stream) {
      if (chunk) {
        const chunkStr = chunk.toString('utf-8');
        // Ollama 流式响应每行是一个 JSON 对象
        const lines = chunkStr.split('\n').filter(line => line.trim());
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line);
            if (parsed.response) {
              fullText += parsed.response;
              onChunk(fullText); // 传递累计的文本
            }
            if (parsed.done) break; // 结束流
          } catch (e) {
            console.warn('解析 Ollama 流式 chunk 失败:', e);
          }
        }
      }
    }

    return fullText;
  } catch (error) {
    console.error('Ollama 流式调用失败:', error);
    throw error;
  }
};

/**
 * 通用 Ollama 调用函数（非流式）
 * @param prompt 提示词
 * @param systemInstruction 系统指令
 * @returns 完整响应文本
 */
const callOllama = async (
  prompt: string,
  systemInstruction: string
): Promise<string> => {
  try {
    const response = await axios.post(
      `${OLLAMA_BASE_URL}/api/generate`,
      {
        model: OLLAMA_MODEL,
        prompt,
        system: systemInstruction,
        stream: false,
        format: "json",
        options: {
          temperature: 0.7,
          num_ctx: 4096,
        },
      },
      {
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return response.data.response || '';
  } catch (error) {
    console.error('Ollama 非流式调用失败:', error);
    throw error;
  }
};

/**
 * 流式生成幻灯片大纲
 * @param topic 主题
 * @param attachments 附件（Ollama 暂不支持文件输入，此处保留参数兼容）
 * @param onChunk 流式回调
 * @returns 幻灯片大纲 JSON 字符串
 */
export const generateOutlineStream = async (
  topic: string,
  attachments: Attachment[] = [],
  onChunk: (text: string) => void
): Promise<string> => {
  try {
    // 构建提示词（Ollama 暂不支持多模态附件，仅使用文本）
    const prompt = `为以下主题创建演示文稿幻灯片大纲：${topic || '提供的内容'}`;

    // 调用 Ollama 流式 API
    const rawResponse = await callOllamaStream(prompt, OUTLINE_SYSTEM_INSTRUCTION, onChunk);

    // 清理响应（移除可能的额外字符，确保纯 JSON）
    const cleanedResponse = rawResponse.trim().replace(/^[\s\S]*?\{/, '{').replace(/\}[\s\S]*?$/, '}');
    return cleanedResponse;
  } catch (error) {
    console.error("生成大纲失败:", error);
    throw error;
  }
};

/**
 * 生成单张幻灯片
 * @param presentationTopic 演示文稿主题
 * @param slideDescription 幻灯片描述
 * @param existingSlides 现有幻灯片
 * @param insertIndex 插入位置
 * @returns 单张幻灯片对象（不含 id）
 */
export const generateSingleSlide = async (
  presentationTopic: string,
  slideDescription: string,
  existingSlides: Slide[] = [],
  insertIndex: number = -1
): Promise<Omit<Slide, 'id'>> => {
  try {
    // 构建上下文
    let contextOutline = "";
    if (existingSlides.length > 0) {
      contextOutline = "\n当前演示文稿大纲：\n";
      for (let i = 0; i <= existingSlides.length; i++) {
        if (i === insertIndex) {
          contextOutline += `>>> [在此插入新幻灯片] <<<\n`;
        }
        if (i < existingSlides.length) {
          const s = existingSlides[i];
          contextOutline += `幻灯片 ${i + 1}：${s.title}（${s.content.replace(/\n/g, '; ').substring(0, 100)}...）\n`;
        }
      }
    }

    // 构建提示词
    const prompt = `
      演示文稿主题：${presentationTopic}
      ${contextOutline}
      新幻灯片需求：${slideDescription}
      请创建一张符合上下文逻辑和风格的单张幻灯片。
    `;

    // 调用 Ollama 非流式 API
    const rawResponse = await callOllama(prompt, SINGLE_SLIDE_SYSTEM_INSTRUCTION);

    // 解析 JSON
    const cleanedResponse = rawResponse.trim().replace(/^[\s\S]*?\{/, '{').replace(/\}[\s\S]*?$/, '}');
    return JSON.parse(cleanedResponse);
  } catch (error) {
    console.error("生成单张幻灯片失败:", error);
    throw error;
  }
};

/**
 * 生成幻灯片图片描述（如需实际生成图片，可对接 Stable Diffusion 等图像模型）
 * @param slide 幻灯片对象
 * @returns 图片生成提示词（可用于其他图像 API）
 */
export const generateSlideImage = async (slide: Slide): Promise<string> => {
  try {
    // 构建图片生成提示词
    const prompt = IMAGE_PROMPT_TEMPLATE.replace(/{visualDescription}/g, slide.visualDescription)
      .replace(/{title}/g, slide.title);

    // 调用 Ollama 获取图片描述
    const imagePrompt = await callOllama(prompt, "你是一位专业的图像生成提示词设计师，输出详细、精准的图像描述。");

    // 若需实际生成图片，可在此处调用 Stable Diffusion/SDXL 等 API（Ollama 暂不支持图像生成）
    // 示例：返回图片提示词，由前端或其他服务处理图像生成
    return imagePrompt;
  } catch (error) {
    console.error("生成图片描述失败:", error);
    return "";
  }
};