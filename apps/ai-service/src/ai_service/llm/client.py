import os
import re
from typing import Type, TypeVar, Optional, Any
from pydantic import BaseModel
from ai_service.core.config import settings
from ai_service.core.logging import logger
from ai_service.models.schemas import (
    JobAnalysis,
    ResumeAnalysis,
    CandidateEvaluation,
    RecommendationType,
    InterviewQuestionsPayload,
)

T = TypeVar("T", bound=BaseModel)

_PLACEHOLDER_PREFIXES = ("your_", "your-", "sk-your", "sk_your", "replace", "placeholder")


def is_openai_configured() -> bool:
    """Checks if a non-placeholder OpenAI API key is configured."""
    raw_key = (settings.OPENAI_API_KEY or os.environ.get("OPENAI_API_KEY") or "").strip()
    if len(raw_key) <= 10:
        return False
    lowered = raw_key.lower()
    if any(lowered.startswith(prefix) for prefix in _PLACEHOLDER_PREFIXES) or "placeholder" in lowered:
        return False
    return True


def get_llm(
    model: Optional[str] = None,
    temperature: float = 0.1,
    max_tokens: Optional[int] = None,
):
    """
    Initializes and returns a LangChain ChatOpenAI instance.
    Model is configured via .env, while temperature and token limits are specified per-agent.
    """
    if not is_openai_configured():
        logger.info(
            "OpenAI API Key is not configured (or is a placeholder). Using Mock LLM simulation for local execution."
        )
        return None

    target_model = model or settings.OPENAI_MODEL
    api_key = (settings.OPENAI_API_KEY or os.environ.get("OPENAI_API_KEY") or "").strip()

    try:
        from langchain_openai import ChatOpenAI

        kwargs: dict[str, Any] = {
            "model": target_model,
            "api_key": api_key,
            "temperature": temperature,
        }
        if settings.OPENAI_BASE_URL:
            kwargs["base_url"] = settings.OPENAI_BASE_URL
        if max_tokens is not None:
            kwargs["max_tokens"] = max_tokens

        logger.info(f"Initialized ChatOpenAI with model '{target_model}'")
        return ChatOpenAI(**kwargs)
    except Exception as ex:
        logger.error(f"Failed to initialize ChatOpenAI: {ex}")

    logger.warning("No live LLM provider could be initialized. Falling back to Mock LLM simulation.")
    return None


class MockStructuredLLM:
    """
    Simulates structured agent responses when an OpenAI API key is not configured.
    Dynamically extracts context from prompts to ensure realistic, deterministic test runs.
    """

    def __init__(self, schema_cls: Type[T]):
        self.schema_cls = schema_cls

    async def ainvoke(self, messages: Any) -> T:
        msg_str = ""
        if isinstance(messages, list):
            for m in messages:
                content = getattr(m, "content", str(m))
                msg_str += f"\n{content}"
        else:
            msg_str = str(messages)

        logger.info(
            f"MockStructuredLLM generating structured response for {self.schema_cls.__name__}"
        )

        if self.schema_cls == JobAnalysis:
            # Extract job title if present in prompt
            title_match = re.search(r"(?:\*\*)?Job Title:?(?:\*\*)?\s*(.+)", msg_str, re.IGNORECASE)
            job_title = (
                title_match.group(1).strip().strip("*").strip() if title_match else "Software Engineer"
            )

            tech_keywords = [
                "react",
                "typescript",
                "javascript",
                "c#",
                "asp.net",
                ".net",
                "dotnet",
                "python",
                "fastapi",
                "postgresql",
                "sql",
                "redis",
                "docker",
                "kubernetes",
                "aws",
                "gcp",
                "azure",
                "go",
                "kafka",
                "graphql",
                "microservices",
            ]
            found_skills = [
                kw.capitalize() for kw in tech_keywords if kw in msg_str.lower()
            ]
            if not found_skills:
                found_skills = ["Software Engineering", "Problem Solving"]

            min_exp = (
                5
                if "senior" in job_title.lower() or "lead" in job_title.lower()
                else (4 if "architect" in job_title.lower() else 2)
            )

            return JobAnalysis(
                title=job_title,
                required_skills=found_skills[:4],
                preferred_skills=found_skills[4:7],
                min_years_experience=min_exp,
                education_level="Bachelor's in Computer Science or equivalent",
                technical_domains=["Backend", "Cloud", "Distributed Systems"]
                if "backend" in job_title.lower()
                else ["Full Stack"],
                key_responsibilities=[
                    "Design and implement robust production microservices",
                    "Collaborate with product and engineering teams to ship features",
                    "Maintain automated testing pipelines and code quality",
                ],
            )

        if self.schema_cls == ResumeAnalysis:
            # Extract candidate name or skills
            name_match = re.search(r"([A-Z][a-z]+ [A-Z][a-z]+)", msg_str)
            name = name_match.group(1) if name_match else "Applicant"

            tech_keywords = [
                "react",
                "typescript",
                "javascript",
                "c#",
                "asp.net",
                ".net",
                "dotnet",
                "python",
                "fastapi",
                "postgresql",
                "sql",
                "redis",
                "docker",
                "kubernetes",
                "aws",
                "gcp",
                "azure",
                "go",
                "kafka",
                "graphql",
                "microservices",
            ]
            found_skills = [
                kw.capitalize() for kw in tech_keywords if kw in msg_str.lower()
            ]
            if not found_skills:
                found_skills = ["Software Engineering", "Full Stack Development"]

            exp_match = re.search(r"(\d+)\+?\s*years?", msg_str, re.IGNORECASE)
            years = float(exp_match.group(1)) if exp_match else 4.0

            return ResumeAnalysis(
                candidate_name=name,
                extracted_skills=found_skills,
                years_of_experience=years,
                education_history=["B.S. in Computer Science"],
                project_highlights=[
                    "Engineered core backend APIs handling high-throughput production workloads",
                    "Implemented CI/CD automation and containerized deployments",
                ],
                certifications=["Cloud Developer Certificate"],
                executive_summary=f"Experienced engineer with {years} years of background across modern software architectures.",
            )

        if self.schema_cls == CandidateEvaluation:
            # Perform dynamic assessment based on prompt text
            req_match = re.search(
                r"(?:Mandatory|Required)\s*Skills:\s*(.+)", msg_str, re.IGNORECASE
            )
            cand_skills_match = re.search(
                r"(?:ATS-)?Extracted\s*Skills:\s*(.+)", msg_str, re.IGNORECASE
            )
            req_exp_match = re.search(
                r"Min(?:imum)?\s*Experience:\s*(\d+)", msg_str, re.IGNORECASE
            )
            cand_exp_match = re.search(
                r"Years of Experience:\s*([\d\.]+)", msg_str, re.IGNORECASE
            )

            raw_req = req_match.group(1).strip() if req_match else ""
            raw_cand = cand_skills_match.group(1).strip() if cand_skills_match else ""

            req_skills = [
                s.strip("[]'\" \r\n").lower()
                for s in raw_req.split(",")
                if s.strip("[]'\" \r\n")
            ]
            cand_skills = [
                s.strip("[]'\" \r\n").lower()
                for s in raw_cand.split(",")
                if s.strip("[]'\" \r\n")
            ]
            min_exp = float(req_exp_match.group(1)) if req_exp_match else 3.0
            cand_exp = float(cand_exp_match.group(1)) if cand_exp_match else 3.0

            if req_skills:
                matches = set(req_skills).intersection(set(cand_skills))
                skill_score = int((len(matches) / len(req_skills)) * 100)
                missing = list(set(req_skills) - set(cand_skills))
            else:
                skill_score = 80
                missing = []

            exp_score = min(int((cand_exp / max(min_exp, 1.0)) * 100), 100)
            overall_score = max(0, min(int(skill_score * 0.6 + exp_score * 0.4), 100))

            if overall_score >= 80:
                rec = RecommendationType.STRONG_HIRE
            elif overall_score >= 65:
                rec = RecommendationType.HIRE
            elif overall_score >= 45:
                rec = RecommendationType.NO_HIRE
            else:
                rec = RecommendationType.STRONG_NO_HIRE

            gaps = [f"Missing required skill: {m}" for m in missing[:3]]
            if cand_exp < min_exp:
                gaps.append(
                    f"Experience ({cand_exp} yrs) below requirement ({min_exp} yrs)"
                )

            return CandidateEvaluation(
                overall_match_score=overall_score,
                skill_match_percentage=skill_score,
                experience_match_percentage=exp_score,
                strengths=[
                    f"Strong alignment in key technologies: {', '.join(cand_skills[:3]) if cand_skills else 'general engineering'}",
                    f"Relevant professional background ({cand_exp:.1f} years)",
                ],
                identified_gaps=gaps,
                recommendation=rec,
                recommendation_reasoning=f"Evaluated match at {overall_score}% with {skill_score}% skill overlap and {exp_score}% experience overlap. Recommended: {rec.value}.",
            )

        if self.schema_cls == InterviewQuestionsPayload:
            from ai_service.agents.question_generator_agent import (
                InterviewQuestionGeneratorAgent,
            )

            q_agent = InterviewQuestionGeneratorAgent()
            ja = JobAnalysis(
                title="Software Engineer", required_skills=["C#", "PostgreSQL", "React"]
            )
            ra = ResumeAnalysis(extracted_skills=["C#", "PostgreSQL", "React"])
            return q_agent._deterministic_fallback(ja, ra)

        # Generic default instance
        return self.schema_cls.model_construct()


def get_structured_llm(
    schema_cls: Type[T],
    model: Optional[str] = None,
    temperature: float = 0.1,
    max_tokens: Optional[int] = None,
):
    """
    Returns an async callable that outputs an instance of schema_cls.
    Accepts agent-specific temperature and token limits.
    """
    llm = get_llm(model=model, temperature=temperature, max_tokens=max_tokens)
    if llm is None:
        return MockStructuredLLM(schema_cls)

    return llm.with_structured_output(schema_cls)
