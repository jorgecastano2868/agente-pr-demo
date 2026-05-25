// Patrulla del Agente PR
// Se ejecuta cada 6h vía workflow schedule.
// Escanea PRs abiertos y aplica escalación progresiva.
//
// Principios aplicados:
//   P2 - Inacción cara: consecuencias visibles y crecientes
//   P4 - Múltiples canales: temporal + social + jerárquico
//   P5 - Cerrar ciclos: persigue hasta resolución
//   P7 - Perfil de decisión: adapta estrategia según patrón histórico

module.exports.run = async ({ github, context }) => {
  const { owner, repo } = context.repo;
  const now = new Date();
  const timeline = [];

  // 1. Obtener todos los PRs abiertos
  const { data: prs } = await github.rest.pulls.list({
    owner, repo, state: 'open', per_page: 100, sort: 'created', direction: 'asc'
  });

  for (const pr of prs) {
    const horasVida = (now - new Date(pr.created_at)) / (1000 * 60 * 60);
    const horasInactivo = (now - new Date(pr.updated_at)) / (1000 * 60 * 60);

    // Obtener reviews del PR
    const { data: reviews } = await github.rest.pulls.listReviews({
      owner, repo, pull_number: pr.number
    });

    const tieneApproval = reviews.some(r => r.state === 'APPROVED');
    const tieneChangesRequested = reviews.some(r => r.state === 'CHANGES_REQUESTED');
    const reviewers = pr.requested_reviewers.map(r => `@${r.login}`).join(', ') || 'sin reviewer asignado';

    // ---- REGLAS DE ESCALACIÓN PROGRESIVA ----

    // Regla 1: 24h sin review → recordatorio al reviewer (canal temporal)
    if (!tieneApproval && horasVida > 24 && horasVida <= 48) {
      await comment(pr.number,
        `⏰ **Recordatorio automático** — Este PR lleva \`${Math.round(horasVida)}h\` esperando review.\n\n` +
        `Reviewers asignados: ${reviewers}\n\n` +
        `*Próximo escalón: si no hay review en 24h más, se notificará al lead.*`
      );
    }

    // Regla 2: 48h sin review → escalar al lead (canal jerárquico)
    if (!tieneApproval && horasVida > 48) {
      const numEscalacion = await github.rest.issues.create({
        owner, repo,
        title: `[ESCALACIÓN] PR #${pr.number} — ${pr.title}`,
        body: `## ⚠️ Escalación automática del Agente PR\n\n` +
          `**PR:** [#${pr.number}](${pr.html_url}) — ${pr.title}\n` +
          `**Autor:** @${pr.user.login}\n` +
          `**Tiempo sin review:** ${Math.round(horasVida)}h\n` +
          `**Reviewers asignados:** ${reviewers}\n` +
          `**Riesgo:** Bloqueo de entrega y acumulación de deuda técnica.\n\n` +
          `### Acción requerida\n` +
          `Se necesita intervención del lead para destrabar este PR: reasignar reviewer, ` +
          `repriorizar, o aceptar el riesgo de demora.`,
        labels: ['escalacion', 'agente-pr', 'prioridad-alta']
      });

      await comment(pr.number,
        `🚨 **Escalación activada.**\n\n` +
        `Este PR lleva \`${Math.round(horasVida)}h\` sin review.\n` +
        `Reviewers: ${reviewers}.\n\n` +
        `Se ha creado un issue de escalación para el lead: [#${numEscalacion.data.number}]` +
        `(${numEscalacion.data.html_url}).`
      );

      // Agregar label de escalado
      await github.rest.issues.addLabels({
        owner, repo, issue_number: pr.number,
        labels: ['escalado']
      });
    }

    // Regla 3: Cambios solicitados sin respuesta > 72h → notificar autor
    if (tieneChangesRequested && horasInactivo > 72) {
      await comment(pr.number,
        `🔄 **PR inactivo por cambios solicitados.**\n\n` +
        `Hace \`${Math.round(horasInactivo)}h\` que se solicitaron cambios y no hay actividad.\n` +
        `@${pr.user.login} — ¿Podés retomar este PR? Si no hay respuesta en 48h, ` +
        `se reportará como estancado en la retrospectiva.`
      );
    }

    // Regla 4: PR > 7 días abierto sin merge → reportar estancamiento
    if (!pr.merged && horasVida > 168) {
      const dias = Math.round(horasVida / 24);
      await comment(pr.number,
        `⚠️ **PR estancado** — Este PR lleva \`${dias} días\` abierto.\n\n` +
        `Se reportará en la retrospectiva del sprint como deuda de integración.\n` +
        `Para destrabarlo: completar cambios pendientes, resolver conflictos, o cerrar si ya no aplica.`
      );

      await github.rest.issues.addLabels({
        owner, repo, issue_number: pr.number,
        labels: ['stale-pr', 'agente-report']
      });
    }

    // ---- REGISTRO EN PERFIL DEL DEVELOPER ----
    timeline.push({
      pr: pr.number,
      horasVida: Math.round(horasVida),
      estado: tieneApproval ? 'aprobado' : (tieneChangesRequested ? 'cambios-solicitados' : 'esperando-review'),
      acciones: []
    });
  }

  // Retornar resumen para logging
  return {
    escaneados: prs.length,
    timestamp: now.toISOString(),
    resumen: timeline
  };
};

// Helper: crear comentario en un PR
async function comment(prNumber, body) {
  // Esta función se inyecta desde el workflow; github y context
  // están disponibles en el closure cuando se llama desde github-script
  try {
    await github.rest.issues.createComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: prNumber,
      body: `**🤖 Agente PR - Patrulla:**\n\n${body}\n\n---\n*Monitoreo automático cada 6h*`
    });
  } catch (err) {
    console.error(`Error comentando en PR #${prNumber}:`, err.message);
  }
}
