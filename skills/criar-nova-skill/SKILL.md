---
name: criar-nova-skill
description: Use ao criar, editar ou revisar uma skill do WorkDev Harness: pasta em skills/ com SKILL.md, frontmatter name e description em português explicando para que serve, recursos em references/ ou scripts/ e conferência pela lista de skills do motor.
---

# Criar uma skill nova

1. Crie a pasta em `harness/skills/<nome-em-portugues>/` (minúsculas, ASCII, hífens; o nome da pasta pode ser igual ao `name`).
2. Escreva `SKILL.md` começando por:
   ```markdown
   ---
   name: nome-em-portugues
   description: Frase em português dizendo o que é e quando usar esta skill.
   ---
   ```
3. No corpo, escreva passos curtos e o que é preciso para conferir o resultado. Recursos opcionais vão em `references/` (documentos), `scripts/` (scripts) e `assets/` (modelos).
4. Não coloque segredos, caminhos absolutos da sua máquina nem arquivos gigantes.
5. As skills ficam registradas por `"skills": {"paths": ["harness/skills"]}` em `.home/config/opencode/opencode.json` e são descobertas recursiveamente, ignorando pastas começadas por ponto. Skills oficiais do Anthropic e da OpenAI ficam com o nome original em inglês; as nossas levam nome em português explicando a função.
6. Confira com o motor: `curl -sf -u "opencode:$(cat .home/secrets/engine-password)" http://127.0.0.1:4096/api/skill` e procure o nome novo. Se não aparecer, reinicie o engine.
7. Para testar, peça numa sessão build para carregar a skill e siga um passo dela.

Referência: `skills/README.md`.
