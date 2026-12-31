import { Octokit } from '@octokit/rest';
import { createSanitizedLogger } from '@secretaria/shared';

const logger = createSanitizedLogger('github-trigger');

export interface TriggerWorkflowInput {
  providerId?: string;
  providerName?: string;
  referenceMonth?: string;
  forceRun?: boolean;
}

export interface GitHubWorkflowRunSummary {
  runId: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
  jobs: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    steps: Array<{
      name: string;
      status: string;
      conclusion: string | null;
      number: number;
    }>;
  }>;
}

export class GitHubActionsTriggerService {
  private octokit: Octokit;
  private owner: string;
  private repo: string;
  private workflowId: string;
  private ref: string;
  private hasAuth: boolean;

  constructor(options?: {
    pat?: string;
    owner?: string;
    repo?: string;
    workflowId?: string;
    ref?: string;
  }) {
    const auth = options?.pat ?? process.env.GITHUB_PAT ?? '';
    this.hasAuth = Boolean(auth);
    this.owner = options?.owner ?? process.env.GITHUB_OWNER ?? 'lucasdlg5';
    this.repo = options?.repo ?? process.env.GITHUB_REPO ?? 'SecretariaCururu';
    this.workflowId =
      options?.workflowId ?? process.env.GITHUB_WORKFLOW_ID ?? 'daily_reconcile.yml';
    this.ref = options?.ref ?? process.env.GITHUB_REF ?? 'main';

    this.octokit = new Octokit({ auth: auth || undefined });
  }

  /**
   * Triggers `.github/workflows/daily_reconcile.yml` via `workflow_dispatch`
   * so Playwright runs on GitHub Actions runners instead of Render's 512MB RAM container.
   */
  async dispatchReconcileWorkflow(input: TriggerWorkflowInput = {}): Promise<{
    dispatched: boolean;
    workflowId: string;
    ref: string;
  }> {
    if (!process.env.GITHUB_PAT) {
      throw new Error('GITHUB_PAT não configurado no ambiente para acionar o GitHub Actions.');
    }

    const inputs: Record<string, string> = {};
    if (input.providerId) inputs.provider_id = input.providerId;
    if (input.providerName) inputs.provider_name = input.providerName;
    if (input.referenceMonth) inputs.reference_month = input.referenceMonth;
    if (input.forceRun !== undefined) inputs.force_run = String(input.forceRun);

    logger.info(
      {
        owner: this.owner,
        repo: this.repo,
        workflowId: this.workflowId,
        ref: this.ref,
        inputs,
      },
      'Acionando workflow_dispatch no GitHub Actions'
    );

    await this.octokit.actions.createWorkflowDispatch({
      owner: this.owner,
      repo: this.repo,
      workflow_id: this.workflowId,
      ref: this.ref,
      inputs,
    });

    return {
      dispatched: true,
      workflowId: this.workflowId,
      ref: this.ref,
    };
  }

  /**
   * Lists recent workflow runs for the reconcile workflow and enriches up to 3 active
   * (`queued` or `in_progress`) runs with job and step progress.
   */
  async listRecentWorkflowRuns(limit = 10): Promise<GitHubWorkflowRunSummary[]> {
    if (!this.hasAuth) {
      return [];
    }

    try {
      const { data } = await this.octokit.actions.listWorkflowRuns({
        owner: this.owner,
        repo: this.repo,
        workflow_id: this.workflowId,
        per_page: limit,
      });

      const runs = data.workflow_runs ?? [];
      let activeJobFetches = 0;
      const summaries: GitHubWorkflowRunSummary[] = [];

      for (const run of runs) {
        const status = run.status ?? 'unknown';
        let jobs: GitHubWorkflowRunSummary['jobs'] = [];

        if (
          (status === 'queued' || status === 'in_progress') &&
          activeJobFetches < 3
        ) {
          activeJobFetches += 1;
          try {
            const jobsRes = await this.octokit.actions.listJobsForWorkflowRun({
              owner: this.owner,
              repo: this.repo,
              run_id: run.id,
            });
            jobs = (jobsRes.data.jobs ?? []).map((job) => ({
              name: job.name,
              status: job.status,
              conclusion: job.conclusion ?? null,
              steps: (job.steps ?? []).map((step) => ({
                name: step.name,
                status: step.status,
                conclusion: step.conclusion ?? null,
                number: step.number,
              })),
            }));
          } catch (jobErr) {
            logger.warn(
              {
                runId: run.id,
                err: jobErr instanceof Error ? jobErr.message : String(jobErr),
              },
              'Falha ao consultar jobs de workflow ativo no GitHub Actions'
            );
          }
        }

        summaries.push({
          runId: run.id,
          status,
          conclusion: run.conclusion ?? null,
          htmlUrl: run.html_url,
          createdAt: run.created_at,
          updatedAt: run.updated_at,
          jobs,
        });
      }

      return summaries;
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Falha ao listar execuções recentes do workflow no GitHub Actions'
      );
      return [];
    }
  }
}
