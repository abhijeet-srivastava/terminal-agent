"""Runs mini-swe-agent on one task. Started by mini-swe-agent.ts.

The agent itself is unchanged. Only its settings, and the container it works in, come
from the benchmark.
"""

import json
import sys
from pathlib import Path

import litellm
import yaml
from minisweagent.agents.default import DefaultAgent
from minisweagent.environments.docker import DockerEnvironment
from minisweagent.models.litellm_model import LitellmModel

# The same as the default of our agent's run_shell. The baseline's own 30 seconds are
# too short for test suites that run under emulation.
COMMAND_TIMEOUT_SECONDS = 120
# The same as our agent's context limit.
CONTEXT_WINDOW = 200_000


class TaskEnvironment(DockerEnvironment):
    """Works in a container that already exists, and leaves it running."""

    def __init__(self, container_id: str, **config):
        self._existing = container_id
        super().__init__(image="", **config)

    def _start_container(self):
        self.container_id = self._existing

    def cleanup(self):
        pass

    def get_template_vars(self, **kwargs):
        # The original describes this machine, and tells the model it is on a Mac.
        container = {"system": "Linux", "release": "", "version": "", "machine": "x86_64"}
        return super().get_template_vars(**container, **kwargs)


class CountingModel(LitellmModel):
    """Saves the tokens of every call at once, so none is lost if the run is stopped."""

    usage_file: Path

    def _query(self, messages, **kwargs):
        response = super()._query(messages, **kwargs)
        usage = response.usage
        details = getattr(usage, "prompt_tokens_details", None)
        line = {
            "inputTokens": usage.prompt_tokens,
            "cachedInputTokens": getattr(details, "cached_tokens", None) or 0,
            "outputTokens": usage.completion_tokens,
        }
        with self.usage_file.open("a") as file:
            file.write(json.dumps(line) + "\n")
        return response


def main():
    task = json.loads(Path(sys.argv[1]).read_text())
    config = yaml.safe_load(Path(task["configFile"]).read_text())
    model = task["model"]
    price = model["usdPerMillionTokens"]
    name = f"openai/{model['model']}"

    litellm.register_model(
        {
            name: {
                "litellm_provider": "openai",
                "mode": "chat",
                "max_input_tokens": CONTEXT_WINDOW,
                "max_output_tokens": model["maxOutputTokens"],
                "input_cost_per_token": price["input"] / 1e6,
                "cache_read_input_token_cost": price["cachedInput"] / 1e6,
                "output_cost_per_token": price["output"] / 1e6,
            }
        }
    )

    # Only what our agent also sends. The config's reasoning_effort is left out.
    model_kwargs = {
        "drop_params": True,
        "api_base": model["baseUrl"],
        "max_tokens": model["maxOutputTokens"],
    }
    templates = {
        key: config["model"][key] for key in ("observation_template", "format_error_template")
    }
    CountingModel.usage_file = Path(task["usageFile"])
    agent = DefaultAgent(
        CountingModel(
            model_name=name,
            model_kwargs=model_kwargs,
            context_window=CONTEXT_WINDOW,
            **templates,
        ),
        TaskEnvironment(
            task["containerId"],
            cwd=task["folder"],
            env=config["environment"]["env"],
            timeout=COMMAND_TIMEOUT_SECONDS,
            interpreter=["bash", "-c"],
        ),
        system_template=config["agent"]["system_template"],
        instance_template=config["agent"]["instance_template"],
        step_limit=task["maxTurns"],
        cost_limit=task["maxCostUsd"],
        output_path=Path(task["trajectoryFile"]),
    )
    agent.run(task["instruction"])


if __name__ == "__main__":
    main()
