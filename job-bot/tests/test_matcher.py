from src.matcher import description_disqualified, score_job, score_jobs, title_passes

PROFILE = {
    "target_titles": ["data engineer", "analytics engineer", "cloud data engineer"],
    "exclude_title_keywords": ["director", "staff", "principal", "architect"],
    "skill_weights": {
        "aws": 3,
        "glue": 3,
        "redshift": 3,
        "airflow": 3,
        "sql": 3,
        "python": 3,
        "bigquery": 2,
        "power bi": 2,
    },
    "min_score": 6,
}


def test_title_passes_matches_target():
    assert title_passes("Senior Data Engineer", PROFILE) is True


def test_title_passes_rejects_non_target():
    assert title_passes("Sales Engineer", PROFILE) is False


def test_title_passes_rejects_excluded_seniority():
    assert title_passes("Director of Data Engineering", PROFILE) is False


def test_title_passes_rejects_solutions_architect_false_positive():
    # "Data Engineering" contains the substring "data engineer", so this
    # would otherwise wrongly match despite being an Architect-level role.
    assert title_passes("Specialist Solutions Architect - Data Engineering", PROFILE) is False


def test_title_passes_rejects_manager_role_at_start_of_title():
    # " manager" (with a leading space) doesn't match when "Manager" is
    # the very first word -- caught in a live run where a Pinterest
    # "Manager II, Engineering- Analytics Engineering" posting slipped
    # through since "manager" had no preceding space to match on.
    profile = {**PROFILE, "exclude_title_keywords": [*PROFILE["exclude_title_keywords"], "manager "]}
    assert title_passes("Manager II, Engineering- Analytics Engineering", profile) is False


def test_score_job_above_threshold():
    job = {
        "title": "Data Engineer II",
        "description": "Build pipelines with AWS Glue, Redshift, Airflow, SQL, and Python.",
        "company": "Acme",
    }
    result = score_job(job, PROFILE)
    assert result is not None
    assert result.score == 3 + 3 + 3 + 3 + 3 + 3  # aws, glue, redshift, airflow, sql, python
    assert set(result.matched_skills) == {"aws", "glue", "redshift", "airflow", "sql", "python"}


def test_score_job_below_threshold_returns_none():
    job = {
        "title": "Data Engineer",
        "description": "We use BigQuery and Power BI occasionally.",
        "company": "Acme",
    }
    assert score_job(job, PROFILE) is None  # 2 + 2 = 4 < min_score 6


def test_score_job_wrong_title_returns_none():
    job = {"title": "Sales Engineer", "description": "AWS Glue Redshift Airflow SQL Python", "company": "Acme"}
    assert score_job(job, PROFILE) is None


def test_description_disqualified_catches_residency_requirement():
    profile = {**PROFILE, "exclude_description_patterns": [r"resid(e[sd]?|ing) in the (u\.?s\.?|united states)"]}
    assert description_disqualified(
        "This is a remote position open to candidates residing in the US.", profile
    ) is True


def test_description_disqualified_false_when_no_pattern_matches():
    profile = {**PROFILE, "exclude_description_patterns": [r"resid(e[sd]?|ing) in the (u\.?s\.?|united states)"]}
    assert description_disqualified("Fully remote, open worldwide.", profile) is False


def test_description_disqualified_false_when_no_patterns_configured():
    assert description_disqualified("residing in the US required", PROFILE) is False


def test_score_job_drops_disqualifying_description():
    profile = {**PROFILE, "exclude_description_patterns": [r"without sponsorship"]}
    job = {
        "title": "Data Engineer",
        "description": "AWS Glue Redshift Airflow SQL Python. Must be authorized to work without sponsorship.",
        "company": "Acme",
    }
    assert score_job(job, profile) is None


def test_description_disqualified_catches_high_years_of_experience_requirement():
    # Found via the auto-apply build: a Notion posting asking for "5+
    # years of experience" scored as a strong skill match despite being
    # unreachable for a 2-year-experience candidate -- the scorer never
    # read seniority language, only skill keywords.
    profile = {
        **PROFILE,
        "exclude_description_patterns": [
            r"\b(minimum of |at least )?([4-9]|1[0-9])\+?\s*years?\b.{0,40}experience"
        ],
    }
    assert description_disqualified(
        "5+ years of experience as a data engineer building core datasets.", profile
    ) is True


def test_description_disqualified_allows_reachable_years_of_experience():
    profile = {
        **PROFILE,
        "exclude_description_patterns": [
            r"\b(minimum of |at least )?([4-9]|1[0-9])\+?\s*years?\b.{0,40}experience"
        ],
    }
    assert description_disqualified(
        "2+ years of experience with AWS, Python, and SQL.", profile
    ) is False


def test_description_disqualified_catches_in_office_anchor_days():
    # Same Notion posting: "We work from our offices on Mondays, Tuesdays
    # and Thursdays (our Anchor Days)" -- not reachable for a
    # remote/India-based candidate, and not caught by the existing
    # metro-area patterns since no city name is required to trigger it.
    profile = {**PROFILE, "exclude_description_patterns": [r"\banchor days?\b"]}
    assert description_disqualified(
        "We work from our offices on Mondays, Tuesdays and Thursdays (our Anchor Days).",
        profile,
    ) is True


def test_score_jobs_sorted_descending():
    jobs = [
        {"title": "Data Engineer", "description": "BigQuery Power BI", "company": "A"},
        {"title": "Data Engineer", "description": "AWS Glue Redshift Airflow SQL Python", "company": "B"},
    ]
    results = score_jobs(jobs, PROFILE)
    assert len(results) == 1  # A scores 2+2=4, below the min_score 6 threshold
    assert results[0].job["company"] == "B"
