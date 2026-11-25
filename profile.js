// Candidate profile shared by the service worker (importScripts) and the
// options page (<script>). No chrome.* at top level so it loads in both.

// Longer profiles crowd the per-minute token budget; the worker truncates
// to this and Options enforces it as maxlength.
const CANDIDATE_PROFILE_MAX_CHARS = 8000;

const DEFAULT_CANDIDATE_PROFILE = `TARGET LANES (fit): software engineering (backend, full-stack, frontend), applied AI / LLM engineering (RAG, agents, LLM apps), machine learning engineering, data science / data analysis, data engineering, DevOps / SRE / platform / cloud infrastructure, research engineering. Internship, co-op, or new-grad level.

NOT A FIT: embedded / firmware, OS / kernel / drivers, compilers, FPGA / chip / hardware design, robotics control, game-engine internals, native mobile (Swift / Kotlin). C and C++ application, backend, or ML work is a fit.

LEVEL: MS Computer Science, Northeastern University, graduating May 2027 (BE Computer Engineering, 2025). No full-time industry experience; two graduate research assistant roles.

WORK AUTHORIZATION: F-1 student. CPT for internships and co-ops, OPT / STEM OPT after graduation. Generic "must be authorized to work in the US" is satisfied. Blocked by citizenship, clearance, an explicit statement that the employer will not sponsor visas (e.g. "does not sponsor", "no sponsorship now or in the future"), or excluding F-1 / OPT / CPT.

WHAT I HAVE DONE:
- ML research: PyTorch pipelines for EEG signal decoding, CNNs, knowledge distillation, 300+ reproducible experiments.
- Data science: causal analysis (difference-in-differences) on 2.6B location records on an HPC cluster (Slurm), power analysis.
- Applied AI: hybrid RAG (embeddings + BM25) with LangChain, Gemini, Qdrant; multi-agent LLM workflows.
- Computer vision: YOLOv8 fine-tuning, MediaPipe, OpenCV, real-time streaming.
- Full-stack: Spring Boot / Spring Security, FastAPI, React / TypeScript, Redis, PostgreSQL, deployed on Azure.

LANGUAGES: Python, Java, C, C++, TypeScript, JavaScript, SQL, R.
TOOLS: Docker, AWS, Azure, Git, Linux, Slurm.`;

// Line endings and trailing spaces don't change meaning, so they must not
// change the hash (and invalidate every cached verdict).
function normalizeProfileText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

// FNV-1a 32-bit over UTF-16 code units, as 8 hex chars.
function profileHash(text) {
  const s = normalizeProfileText(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Stored profile text, or the default when it is missing or blank.
function resolveCandidateProfile(stored) {
  const t = normalizeProfileText(stored);
  return t || DEFAULT_CANDIDATE_PROFILE;
}
