pipeline {
    agent any

    stages {
        stage('Checkout') {
            steps { checkout scm }
        }

        stage('Install & Sanity') {
            steps {
                sh 'npm install --global corepack@latest'
                sh 'corepack enable'
                sh 'corepack prepare pnpm@latest --activate'
                sh 'pnpm install --frozen-lockfile'
                sh 'node --check server.js'
            }
        }

        stage('Sync Code') {
            steps {
                sshagent(credentials: ['ledger-deploy']) {
                    sh '''
                        rsync -az --delete \
                          --exclude='.git' \
                          --exclude='node_modules' \
                          --exclude='.env' \
                          --exclude='data' \
                          ./ ${DEPLOY_HOST}:${DEPLOY_DIR}/
                    '''
                }
            }
        }

        stage('Install Deps on Target') {
            steps {
                sshagent(credentials: ['ledger-deploy']) {
                    sh '''
                        ssh ${DEPLOY_HOST} "cd ${DEPLOY_DIR} && pnpm install --frozen-lockfile --prod"
                    '''
                }
            }
        }

        stage('Restart') {
            steps {
                sshagent(credentials: ['ledger-deploy']) {
                    sh '''
                        ssh ${DEPLOY_HOST} "sudo systemctl restart ${SERVICE} && sleep 3 && sudo systemctl is-active ${SERVICE}"
                    '''
                }
            }
        }
    }

    post {
        failure {
            echo "Deploy failed, check journalctl -u ${SERVICE} on target"
        }
    }
}