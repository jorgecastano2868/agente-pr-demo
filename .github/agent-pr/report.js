// Reporte Semanal del Agente PR
// Se ejecuta cada lunes 8am vía workflow schedule.
//
// Principios aplicados:
//   P8 - Brecha propia: la desviación entre planificado y ejecutado es métrica del agente
//   P2 - Inacción cara: visibilidad pública del cumplimiento
//   P5 - Cerrar ciclos: reporte de cierre semanal

module.exports.generar = async ({ github, context }) => {
  const { owner, repo } = context.repo;
  const now = new Date();
  const unaSemanaAtras = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  // 1. Obtener PRs mergeados en la última semana
  const { data: prsCerrados } = await github.rest.pulls.list({
    owner, repo,
    state: 'closed',
    per_page: 100,
    sort: 'updated',
    direction: 'desc'
  });

  const prsMergeados = prsCerrados.filter(p =>
    p.merged_at && new Date(p.merged_at) > unaSemanaAtras
  );

  // 2. Calcular métricas
  let totalCicloHoras = 0;
  let totalBrechaHoras = 0;
  let prsSinReview48h = 0;
  let prsConDocFaltante = 0;

  // Deadline de referencia: 72h desde creación a merge
  const DEADLINE_TOTAL_H = 72;

  const metricsPorDev = {};

  for (const pr of prsMergeados) {
    const creado = new Date(pr.created_at);
    const mergeado = new Date(pr.merged_at);
    const horasCiclo = (mergeado - creado) / (1000 * 60 * 60);
    const brecha = Math.max(0, horasCiclo - DEADLINE_TOTAL_H);

    totalCicloHoras += horasCiclo;
    totalBrechaHoras += brecha;

    // Obtener labels del PR
    const { data: labels } = await github.rest.issues.listLabelsOnIssue({
      owner, repo, issue_number: pr.number
    });
    const labelNames = labels.map(l => l.name);

    // Detectar PRs sin review temprano
    const { data: reviews } = await github.rest.pulls.listReviews({
      owner, repo, pull_number: pr.number
    });

    // Buscar primera review aprobatoria
    const primeraReview = reviews.find(r => r.state === 'APPROVED');
    const horasHastaReview = primeraReview
      ? (new Date(primeraReview.submitted_at) - creado) / (1000 * 60 * 60)
      : null;

    if (!horasHastaReview || horasHastaReview > 48) {
      prsSinReview48h++;
    }

    if (labelNames.includes('doc-pendiente')) {
      prsConDocFaltante++;
    }

    // Métricas por developer
    const autor = pr.user.login;
    if (!metricsPorDev[autor]) {
      metricsPorDev[autor] = { prs: 0, brechaTotal: 0, ciclos: [], sinReview: 0 };
    }
    metricsPorDev[autor].prs++;
    metricsPorDev[autor].brechaTotal += brecha;
    metricsPorDev[autor].ciclos.push(Math.round(horasCiclo));
    if (!horasHastaReview || horasHastaReview > 48) {
      metricsPorDev[autor].sinReview++;
    }
  }

  // 3. Calcular efectividad del agente
  const totalPRs = prsMergeados.length;
  const promedioCiclo = totalPRs > 0 ? Math.round(totalCicloHoras / totalPRs) : 0;
  const efectividad = totalPRs > 0
    ? Math.round((1 - totalBrechaHoras / totalCicloHoras) * 100)
    : 100;

  // 4. Identificar cuellos de botella
  const cuellos = [];
  if (prsSinReview48h > 0) {
    cuellos.push(`🔴 Revisión lenta: ${prsSinReview48h}/${totalPRs} PRs tardaron >48h en recibir primera review`);
  }
  if (prsConDocFaltante > 0) {
    cuellos.push(`📝 Documentación faltante: ${prsConDocFaltante}/${totalPRs} PRs tenían doc pendiente`);
  }

  // Developers con mayor brecha
  const topBrecha = Object.entries(metricsPorDev)
    .sort(([, a], [, b]) => b.brechaTotal - a.brechaTotal)
    .slice(0, 5);

  // 5. Generar cuerpo del reporte
  const reporte = `## 📊 Reporte Semanal del Agente PR

**Período:** ${unaSemanaAtras.toLocaleDateString()} → ${now.toLocaleDateString()}

---

### Efectividad del Agente: **${efectividad}%**
${efectividad >= 80 ? '✅ Objetivo cumplido (≥80%)' : '⚠️ Por debajo del objetivo. Se requieren ajustes.'}

| Métrica | Valor |
|---------|-------|
| PRs mergeados | ${totalPRs} |
| Tiempo promedio de ciclo | ${promedioCiclo}h |
| Brecha total acumulada | ${Math.round(totalBrechaHoras)}h |
| Objetivo de ciclo | ${DEADLINE_TOTAL_H}h |

### Brecha por Developer
${topBrecha.length > 0
  ? topBrecha.map(([dev, m]) =>
      `- **@${dev}**: ${m.brechaTotal}h de brecha (${m.prs} PRs, promedio ${Math.round(m.brechaTotal / m.prs)}h/PR)`
    ).join('\n')
  : 'Sin datos esta semana.'}

### Cuellos de Botella Detectados
${cuellos.length > 0 ? cuellos.join('\n') : '✅ Sin cuellos de botella significativos esta semana.'}

### Intervenciones del Agente
- PRs escalados al lead: _contar desde issues etiquetados_
- PRs con recordatorio automático: _pendiente_

### Mejora Propuesta
${efectividad >= 80
  ? 'Mantener estrategia actual. Considerar reducir deadline de review a 18h para mejorar aún más la velocidad de ciclo.'
  : 'Reasignar reviewers más agresivamente en PRs sin review > 24h. Revisar asignación de carga entre developers del equipo.'}

---
*Reporte generado automáticamente por el Agente PR*
*Próximo reporte: ${new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toLocaleDateString()}*`;

  // 6. Crear issue con el reporte
  const { data: issue } = await github.rest.issues.create({
    owner, repo,
    title: `Reporte Agente PR — Semana del ${unaSemanaAtras.toLocaleDateString()}`,
    body: reporte,
    labels: ['agente-report', 'reporte-semanal']
  });

  // 7. Guardar métricas como artifact (usando cache temporal mediante issue comment)
  const metricsJSON = JSON.stringify({
    semana: unaSemanaAtras.toISOString().slice(0, 10),
    totalPRs,
    efectividad,
    brechaTotal: Math.round(totalBrechaHoras),
    promedioCiclo,
    cuellos: cuellos.length,
    topBrecha: topBrecha.map(([d, m]) => ({ developer: d, brecha: m.brechaTotal }))
  });

  // Postear datos como comentario para trazabilidad
  await github.rest.issues.createComment({
    owner, repo,
    issue_number: issue.number,
    body: `**Datos internos del agente:**\n\`\`\`json\n${metricsJSON}\n\`\`\``
  });

  return {
    efectividad,
    totalPRs,
    brechaTotal: Math.round(totalBrechaHoras),
    promedioCiclo,
    reporteUrl: issue.html_url
  };
};
